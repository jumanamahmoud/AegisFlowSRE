"""
backend/tests/test_auth.py
===========================
Login and roles (FR-32), exercised with REAL signed tokens.

A throwaway ES256 key pair stands in for the Supabase project's signing key;
the verifier is the production TokenVerifier, only its JWKS source is local.
"""

from __future__ import annotations

import time
import uuid

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import FastAPI
from fastapi.testclient import TestClient

from core.auth import (
    AuthError,
    Principal,
    Role,
    RoleLookup,
    TokenVerifier,
    get_current_user,
    get_role_lookup,
    get_token_verifier,
)
from database.supabase_client import get_supabase
from routers.admin import admin_router, auth_router
from tests.fakes import FakeSupabase

PROJECT = "https://test-project.supabase.co"
ISSUER = f"{PROJECT}/auth/v1"
KID = "test-key-1"

_PRIVATE = ec.generate_private_key(ec.SECP256R1())
_OTHER_PRIVATE = ec.generate_private_key(ec.SECP256R1())


class _LocalJWKS:
    """Same interface as jwt.PyJWKClient, serving our test public key."""

    def __init__(self, public_key):
        self._key = public_key

    def get_signing_key_from_jwt(self, token):
        header = jwt.get_unverified_header(token)
        if header.get("kid") != KID:
            raise jwt.PyJWKClientError("Unable to find a signing key that matches")
        return type("SigningKey", (), {"key": self._key})()


def make_token(user_id=None, *, email="alice@example.com", key=_PRIVATE, alg="ES256",
               exp_in=3600, aud="authenticated", iss=ISSUER, kid=KID, **extra):
    now = int(time.time())
    claims = {"sub": user_id or str(uuid.uuid4()), "email": email, "aud": aud, "iss": iss,
              "iat": now, "exp": now + exp_in, "role": "authenticated", **extra}
    return jwt.encode(claims, key, algorithm=alg, headers={"kid": kid})


VERIFIER = TokenVerifier(PROJECT, jwks_client=_LocalJWKS(_PRIVATE.public_key()))


# ---------------------------------------------------------------------------
# TokenVerifier
# ---------------------------------------------------------------------------


class TestTokenVerifier:
    def test_valid_token(self):
        uid = str(uuid.uuid4())
        claims = VERIFIER.verify(make_token(uid))
        assert claims["sub"] == uid and claims["email"] == "alice@example.com"

    def test_expired_token(self):
        with pytest.raises(AuthError, match="expired"):
            VERIFIER.verify(make_token(exp_in=-120))

    def test_signed_by_another_key(self):
        with pytest.raises(AuthError):
            VERIFIER.verify(make_token(key=_OTHER_PRIVATE))

    def test_wrong_audience(self):
        with pytest.raises(AuthError):
            VERIFIER.verify(make_token(aud="anon"))

    def test_wrong_issuer(self):
        with pytest.raises(AuthError):
            VERIFIER.verify(make_token(iss="https://evil.supabase.co/auth/v1"))

    def test_unknown_key_id(self):
        with pytest.raises(AuthError):
            VERIFIER.verify(make_token(kid="rotated-away"))

    def test_hs256_token_rejected(self):
        """Algorithm confusion: an HMAC token must never be accepted."""
        now = int(time.time())
        forged = jwt.encode({"sub": "x", "aud": "authenticated", "iss": ISSUER, "exp": now + 60},
                            "secret", algorithm="HS256", headers={"kid": KID})
        with pytest.raises(AuthError):
            VERIFIER.verify(forged)

    def test_unsigned_token_rejected(self):
        now = int(time.time())
        unsigned = jwt.encode({"sub": "x", "aud": "authenticated", "iss": ISSUER, "exp": now + 60},
                              None, algorithm="none", headers={"kid": KID})
        with pytest.raises(AuthError):
            VERIFIER.verify(unsigned)

    def test_anonymous_session_rejected(self):
        with pytest.raises(AuthError, match="anonymous"):
            VERIFIER.verify(make_token(is_anonymous=True))

    def test_garbage(self):
        with pytest.raises(AuthError):
            VERIFIER.verify("not.a.jwt")


# ---------------------------------------------------------------------------
# Role lookup
# ---------------------------------------------------------------------------


class TestRoleLookup:
    def test_reads_role_and_caches(self):
        db = FakeSupabase()
        uid = str(uuid.uuid4())
        db.tables["user_roles"] = [{"user_id": uid, "role": "responder"}]
        calls = []
        lookup = RoleLookup(client_factory=lambda: calls.append(1) or db, ttl_seconds=60)
        assert lookup.role_for(uid) is Role.RESPONDER
        assert lookup.role_for(uid) is Role.RESPONDER
        assert len(calls) == 1

    def test_missing_row_is_none(self):
        lookup = RoleLookup(client_factory=FakeSupabase)
        assert lookup.role_for(str(uuid.uuid4())) is None

    def test_invalidate_rereads(self):
        db = FakeSupabase()
        uid = str(uuid.uuid4())
        db.tables["user_roles"] = [{"user_id": uid, "role": "viewer"}]
        lookup = RoleLookup(client_factory=lambda: db, ttl_seconds=60)
        assert lookup.role_for(uid) is Role.VIEWER
        db.tables["user_roles"][0]["role"] = "admin"
        assert lookup.role_for(uid) is Role.VIEWER  # cached
        lookup.invalidate(uid)
        assert lookup.role_for(uid) is Role.ADMIN

    def test_role_ordering(self):
        assert Role.ADMIN.rank > Role.RESPONDER.rank > Role.VIEWER.rank
        p = Principal("u", None, Role.RESPONDER)
        assert p.has(Role.VIEWER) and p.has(Role.RESPONDER) and not p.has(Role.ADMIN)
        assert p.actor == "user:u"


# ---------------------------------------------------------------------------
# End to end through HTTP: real token -> real dependency -> role from DB
# ---------------------------------------------------------------------------


class TestAuthHttp:
    def setup_method(self):
        self.db = FakeSupabase()
        self.db.tables["user_roles"] = []
        self.roles = RoleLookup(client_factory=lambda: self.db, ttl_seconds=60)
        app = FastAPI()
        app.include_router(auth_router, prefix="/auth")
        app.include_router(admin_router, prefix="/admin")
        app.dependency_overrides[get_token_verifier] = lambda: VERIFIER
        app.dependency_overrides[get_role_lookup] = lambda: self.roles
        app.dependency_overrides[get_supabase] = lambda: self.db
        self.client = TestClient(app)

    def add_user(self, role: str, email: str) -> tuple[str, str]:
        uid = str(uuid.uuid4())
        self.db.tables["user_roles"].append(
            {"user_id": uid, "role": role, "updated_at": "2026-11-23T00:00:00+00:00", "updated_by": "test"})
        self.db.auth_users.append({"id": uid, "email": email})
        return uid, make_token(uid, email=email)

    def get(self, path, token=None):
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        return self.client.get(path, headers=headers)

    def test_me_returns_identity_and_role(self):
        uid, token = self.add_user("responder", "alice@example.com")
        resp = self.get("/auth/me", token)
        assert resp.status_code == 200
        assert resp.json() == {"user_id": uid, "email": "alice@example.com", "role": "responder"}

    def test_no_header_401(self):
        resp = self.get("/auth/me")
        assert resp.status_code == 401
        assert resp.headers["www-authenticate"] == "Bearer"

    def test_bad_token_401(self):
        assert self.get("/auth/me", "garbage").status_code == 401
        assert self.get("/auth/me", make_token(exp_in=-100)).status_code == 401

    def test_wrong_scheme_401(self):
        _, token = self.add_user("admin", "a@example.com")
        resp = self.client.get("/auth/me", headers={"Authorization": f"Basic {token}"})
        assert resp.status_code == 401

    def test_valid_token_without_role_row_403(self):
        resp = self.get("/auth/me", make_token(str(uuid.uuid4())))
        assert resp.status_code == 403
        assert resp.json()["detail"] == "No role assigned to this account"

    def test_admin_lists_users_with_emails(self):
        _, admin_token = self.add_user("admin", "boss@example.com")
        self.add_user("viewer", "carol@example.com")
        resp = self.get("/admin/users", admin_token)
        assert resp.status_code == 200
        assert [(u["email"], u["role"]) for u in resp.json()] == [
            ("boss@example.com", "admin"), ("carol@example.com", "viewer"),
        ]

    @pytest.mark.parametrize("role", ["viewer", "responder"])
    def test_non_admin_cannot_list_users(self, role):
        _, token = self.add_user(role, "x@example.com")
        assert self.get("/admin/users", token).status_code == 403

    def test_admin_promotes_user_and_it_is_audited(self):
        _, admin_token = self.add_user("admin", "boss@example.com")
        carol_id, carol_token = self.add_user("viewer", "carol@example.com")
        assert self.get("/auth/me", carol_token).json()["role"] == "viewer"  # cached now

        resp = self.client.put(f"/admin/users/{carol_id}/role", json={"role": "responder"},
                               headers={"Authorization": f"Bearer {admin_token}"})
        assert resp.status_code == 200
        assert resp.json()["role"] == "responder"
        assert resp.json()["updated_by"] == "boss@example.com"
        # cache invalidated: takes effect on carol's next request
        assert self.get("/auth/me", carol_token).json()["role"] == "responder"

        event = self.db.tables["audit_events"][-1]
        assert event["event_type"] == "user.role_changed"
        assert event["incident_id"] is None
        assert event["actor"] == "boss@example.com"
        assert event["payload"] == {"user_id": carol_id, "from": "viewer", "to": "responder"}

    def test_admin_cannot_change_own_role(self):
        admin_id, admin_token = self.add_user("admin", "boss@example.com")
        resp = self.client.put(f"/admin/users/{admin_id}/role", json={"role": "viewer"},
                               headers={"Authorization": f"Bearer {admin_token}"})
        assert resp.status_code == 409

    def test_change_role_unknown_user_404(self):
        _, admin_token = self.add_user("admin", "boss@example.com")
        headers = {"Authorization": f"Bearer {admin_token}"}
        assert self.client.put(f"/admin/users/{uuid.uuid4()}/role", json={"role": "viewer"},
                               headers=headers).status_code == 404
        assert self.client.put("/admin/users/not-a-uuid/role", json={"role": "viewer"},
                               headers=headers).status_code == 404

    def test_invalid_role_422(self):
        _, admin_token = self.add_user("admin", "boss@example.com")
        target, _ = self.add_user("viewer", "c@example.com")
        resp = self.client.put(f"/admin/users/{target}/role", json={"role": "superuser"},
                               headers={"Authorization": f"Bearer {admin_token}"})
        assert resp.status_code == 422

    def test_responder_cannot_promote(self):
        _, token = self.add_user("responder", "r@example.com")
        target, _ = self.add_user("viewer", "c@example.com")
        resp = self.client.put(f"/admin/users/{target}/role", json={"role": "admin"},
                               headers={"Authorization": f"Bearer {token}"})
        assert resp.status_code == 403
        assert self.db.tables["user_roles"][1]["role"] == "viewer"


# ---------------------------------------------------------------------------
# Adding people and switching accounts off (FR-55)
# ---------------------------------------------------------------------------

WELCOME = "http://localhost:3000/welcome"


class TestPeopleAdmin:
    setup_http = TestAuthHttp.setup_method
    get = TestAuthHttp.get

    def add_user(self, role, email):
        """An existing account someone has signed in to (not an open invitation)."""
        uid, token = TestAuthHttp.add_user(self, role, email)
        self.db.auth_users[-1]["last_sign_in_at"] = "2026-12-01T00:00:00+00:00"
        return uid, token

    def setup_method(self):
        self.setup_http()
        self.admin_id, self.admin = self.add_user("admin", "boss@example.com")

    def call(self, method, path, token=None, **kw):
        return self.client.request(method, path, headers={"Authorization": f"Bearer {token or self.admin}"}, **kw)

    def invite(self, email="new@example.com", **kw):
        return self.call("POST", "/admin/users", json={"email": email, "redirect_to": WELCOME, **kw})

    def events(self, kind):
        return [e for e in self.db.tables["audit_events"] if e["event_type"] == kind]

    def test_invite_by_email_sets_role_name_and_is_audited(self):
        r = self.invite("New@Example.com", role="admin", display_name="  Nia New ")
        assert r.status_code == 201, r.text
        body = r.json()
        assert body["delivered_by"] == "email" and body["link"] is None
        u = body["user"]
        assert (u["email"], u["role"], u["display_name"], u["status"], u["invited_by"]) == \
            ("new@example.com", "admin", "Nia New", "invited", "boss@example.com")
        assert self.db.sent_invites == [{"email": "new@example.com", "redirect_to": WELCOME,
                                         "data": {"display_name": "Nia New"}}]
        [ev] = self.events("user.invited")
        assert ev["actor"] == "boss@example.com" and ev["payload"]["role"] == "admin"
        assert "link" not in ev["payload"]

    def test_failed_email_falls_back_to_a_link_shown_once(self):
        self.db.mail_error = RuntimeError("Email address not authorized")
        r = self.invite()
        assert r.status_code == 201
        body = r.json()
        assert body["delivered_by"] == "link" and body["link"].startswith("https://")
        assert "not authorized" in body["email_error"]
        assert body["link"] not in str(self.db.tables["audit_events"])  # never stored
        assert body["link"] not in str(self.db.tables["user_roles"])

    def test_link_only_sends_no_email(self):
        r = self.invite(delivery="link")
        assert r.json()["delivered_by"] == "link" and self.db.sent_invites == []

    @pytest.mark.parametrize("body,code", [
        ({"email": "not-an-email", "redirect_to": WELCOME}, 422),
        ({"email": "a@example.com", "redirect_to": "https://evil.example/steal"}, 422),
        ({"email": "a@example.com", "redirect_to": "javascript:alert(1)//welcome"}, 422),
        ({"email": "a@example.com", "redirect_to": WELCOME, "display_name": "x" * 81}, 422),
        ({"email": "a@example.com", "redirect_to": WELCOME, "role": "owner"}, 422),
    ])
    def test_bad_invitations_are_refused(self, body, code):
        assert self.call("POST", "/admin/users", json=body).status_code == code
        assert self.db.sent_invites == []

    def test_existing_email_is_refused(self):
        self.add_user("viewer", "carol@example.com")
        r = self.invite("CAROL@example.com")
        assert r.status_code == 409 and "already has an account" in r.json()["detail"]

    def test_only_admins_invite(self):
        _, token = self.add_user("responder", "r@example.com")
        assert self.call("POST", "/admin/users", token, json={"email": "x@example.com",
                                                              "redirect_to": WELCOME}).status_code == 403

    def test_opening_the_link_without_a_password_is_still_an_invitation(self):
        """The 14 Dec live test: the link was opened on a phone (Supabase
        confirmed the email and signed them in) but no password was chosen."""
        uid = self.invite(delivery="link").json()["user"]["user_id"]
        auth_user = next(u for u in self.db.auth_users if u["id"] == uid)
        auth_user.update(email_confirmed_at="2026-12-14T10:39:56+00:00", last_sign_in_at="2026-12-14T10:39:56+00:00")
        [row] = [u for u in self.call("GET", "/admin/users").json() if u["user_id"] == uid]
        assert row["status"] == "invited" and row["link_opened"] is True

        # a link for them is a "choose your password" (recovery) link
        r = self.call("POST", f"/admin/users/{uid}/invite", json={"redirect_to": WELCOME, "delivery": "link"})
        assert r.status_code == 200 and "type=recovery" in r.json()["link"]
        assert self.db.sent_invites == []

        # an email for them is the real invitation again: the half-used account
        # is replaced by a fresh invitation with the same role and name
        r = self.call("POST", f"/admin/users/{uid}/invite", json={"redirect_to": WELCOME, "delivery": "email"})
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["delivered_by"] == "email" and body["link"] is None
        new_id = body["user"]["user_id"]
        assert new_id != uid and body["user"]["status"] == "invited" and body["user"]["link_opened"] is False
        assert self.db.sent_invites == [{"email": "new@example.com", "redirect_to": WELCOME, "data": {}}]
        assert [u["id"] for u in self.db.auth_users if u["email"] == "new@example.com"] == [new_id]
        [row] = [u for u in self.call("GET", "/admin/users").json() if u["email"] == "new@example.com"]
        assert row["user_id"] == new_id and row["role"] == "responder" and row["status"] == "invited"
        resent = self.events("user.invite_resent")
        assert len(resent) == 2 and resent[-1]["payload"]["replaced_user_id"] == uid

        # the new invitation can still be removed
        assert self.call("DELETE", f"/admin/users/{new_id}").status_code == 204

    def test_reinviting_an_opened_link_keeps_role_name_and_assignments(self):
        INC_ID = "00000000-0000-4000-8000-000000000001"
        uid = self.invite(delivery="link", role="responder", display_name="Rae").json()["user"]["user_id"]
        next(u for u in self.db.auth_users if u["id"] == uid)["email_confirmed_at"] = "2026-12-14T10:39:56+00:00"
        self.db.tables["incidents"].append({"id": INC_ID, "assigned_to": uid, "assigned_to_email": "new@example.com"})
        r = self.call("POST", f"/admin/users/{uid}/invite", json={"redirect_to": WELCOME, "delivery": "email"})
        u = r.json()["user"]
        assert (u["role"], u["display_name"], u["invited_by"]) == ("responder", "Rae", "boss@example.com")
        assert self.db.sent_invites[-1]["data"] == {"display_name": "Rae"}
        assert next(i for i in self.db.tables["incidents"] if i["id"] == INC_ID)["assigned_to"] == u["user_id"]

    def test_invitation_emails_are_limited(self):
        from routers import admin as admin_router
        uid = self.invite().json()["user"]["user_id"]  # the first email counts
        again = lambda: self.call("POST", f"/admin/users/{uid}/invite",
                                  json={"redirect_to": WELCOME, "delivery": "email"})
        r = again()
        assert r.status_code == 429 and "Try again in 10 minutes" in r.json()["detail"]
        assert len(self.db.sent_invites) == 1 and self.events("user.invite_resent") == []
        # links send nothing, so they're never limited
        r = self.call("POST", f"/admin/users/{uid}/invite", json={"redirect_to": WELCOME, "delivery": "link"})
        assert r.status_code == 200 and r.json()["link"]

        # past the cool-down, up to the daily cap
        for ev in self.db.tables["audit_events"]:
            ev["occurred_at"] = "2000-01-01T00:00:00+00:00"  # long ago: outside the 24 hours
        old_cooldown = admin_router.INVITE_EMAIL_COOLDOWN
        admin_router.INVITE_EMAIL_COOLDOWN = admin_router.timedelta(0)
        try:
            for _ in range(admin_router.INVITE_EMAILS_PER_DAY):
                assert again().status_code == 200
            r = again()
            assert r.status_code == 429 and "Use Get a link" in r.json()["detail"]
        finally:
            admin_router.INVITE_EMAIL_COOLDOWN = old_cooldown
        # the cap follows the address: removing and adding the person again doesn't reset it
        assert self.call("DELETE", f"/admin/users/{uid}").status_code == 204
        assert self.invite().status_code == 429
        assert self.invite(delivery="link").status_code == 201

    def test_choosing_a_password_accepts_the_invitation(self):
        uid = self.invite(delivery="link").json()["user"]["user_id"]
        token = make_token(uid, email="new@example.com")
        assert self.client.post("/auth/welcome", headers={"Authorization": f"Bearer {token}"}).status_code == 204
        [row] = [u for u in self.call("GET", "/admin/users").json() if u["user_id"] == uid]
        assert row["status"] == "active" and row["accepted_at"] and row["link_opened"] is False
        assert [e["actor"] for e in self.events("user.joined")] == ["new@example.com"]
        # repeating it, or an account that was never invited, changes nothing
        self.client.post("/auth/welcome", headers={"Authorization": f"Bearer {token}"})
        self.client.post("/auth/welcome", headers={"Authorization": f"Bearer {self.admin}"})
        assert len(self.events("user.joined")) == 1
        # an accepted invitation can't be sent again or removed
        assert self.call("POST", f"/admin/users/{uid}/invite", json={"redirect_to": WELCOME}).status_code == 409
        assert self.call("DELETE", f"/admin/users/{uid}").status_code == 409

    def test_switch_off_refuses_the_session_at_once_and_back_on(self):
        carol_id, carol = self.add_user("responder", "carol@example.com")
        assert self.get("/auth/me", carol).status_code == 200  # cached as allowed
        r = self.call("POST", f"/admin/users/{carol_id}/disable")
        assert r.status_code == 200 and r.json()["status"] == "switched_off"
        assert next(u for u in self.db.auth_users if u["id"] == carol_id)["banned_until"]
        r = self.get("/auth/me", carol)
        assert r.status_code == 403 and "switched off" in r.json()["detail"]
        assert self.call("POST", f"/admin/users/{carol_id}/disable").status_code == 409
        r = self.call("POST", f"/admin/users/{carol_id}/enable")
        assert r.status_code == 200 and r.json()["status"] == "active"
        assert self.get("/auth/me", carol).status_code == 200
        assert [len(self.events(k)) for k in ("user.disabled", "user.enabled")] == [1, 1]

    def test_cannot_switch_off_or_remove_yourself(self):
        assert self.call("POST", f"/admin/users/{self.admin_id}/disable").status_code == 409
        assert self.call("DELETE", f"/admin/users/{self.admin_id}").status_code == 409

    def test_the_last_active_admin_is_kept(self):
        other_id, other = self.add_user("admin", "other@example.com")
        # two active admins: other may switch boss off
        assert self.call("POST", f"/admin/users/{self.admin_id}/disable", other).status_code == 200
        # other is now the last active admin; boss is switched off and refused outright
        assert self.call("POST", f"/admin/users/{other_id}/disable").status_code == 403
        assert self.call("POST", f"/admin/users/{self.admin_id}/enable", other).status_code == 200
        # boss is back: with two active admins, demoting one is fine
        assert self.call("PUT", f"/admin/users/{other_id}/role", json={"role": "viewer"}).status_code == 200
        # boss is the last active admin: a third, switched-off admin can't leave the system with none
        third_id, third = self.add_user("admin", "third@example.com")
        next(r for r in self.db.tables["user_roles"] if r["user_id"] == third_id)["disabled_at"] = "x"
        assert self.call("POST", f"/admin/users/{third_id}/enable").status_code == 200
        assert self.call("PUT", f"/admin/users/{self.admin_id}/role", third, json={"role": "viewer"}).status_code == 200
        r = self.call("POST", f"/admin/users/{third_id}/disable", third)
        assert r.status_code == 409  # yourself
        r = self.call("PUT", f"/admin/users/{third_id}/role", third, json={"role": "viewer"})
        assert r.status_code == 409  # yourself, and the last admin

    def test_last_admin_rule_itself(self):
        from routers.admin import _keep_an_admin
        from fastapi import HTTPException
        _keep_an_admin(self.db, "someone-else", "switch off")  # boss remains: fine
        with pytest.raises(HTTPException) as e:
            _keep_an_admin(self.db, self.admin_id, "demote")
        assert e.value.status_code == 409 and "last active administrator" in e.value.detail

    def test_remove_only_open_invitations(self):
        uid = self.invite(delivery="link").json()["user"]["user_id"]
        carol_id, _ = self.add_user("viewer", "carol@example.com")
        next(u for u in self.db.auth_users if u["id"] == carol_id)["last_sign_in_at"] = "2026-12-02T00:00:00+00:00"
        r = self.call("DELETE", f"/admin/users/{carol_id}")
        assert r.status_code == 409 and "switch this account off" in r.json()["detail"]
        assert self.call("DELETE", f"/admin/users/{uid}").status_code == 204
        assert uid not in [u["id"] for u in self.db.auth_users]
        assert [e["payload"]["email"] for e in self.events("user.removed")] == ["new@example.com"]

    def test_list_shows_status_and_people_skip_switched_off(self):
        self.invite(display_name="Nia New", role="responder", delivery="link")
        carol_id, _ = self.add_user("responder", "carol@example.com")
        self.call("POST", f"/admin/users/{carol_id}/disable")
        listed = {u["email"]: u["status"] for u in self.call("GET", "/admin/users").json()}
        assert listed == {"boss@example.com": "active", "carol@example.com": "switched_off",
                          "new@example.com": "invited"}
