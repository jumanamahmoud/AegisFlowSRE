"""
backend/core/reauth.py
=======================
"Type your password again" for the most serious changes (giving or taking
away administrator rights). A signed-in session alone isn't enough there: it
could be a screen someone walked away from.

The check signs in to Supabase with the email and password on a throwaway
client, then signs that one session out again (scope "local": the person's
dashboard session is untouched). Supabase rate-limits sign-in attempts, so
this can't be used to guess passwords quickly.

Routes take the checker as a dependency (``get_password_check``) so tests can
swap it.
"""

from __future__ import annotations

import logging
from typing import Callable

from supabase import ClientOptions, create_client

from database.supabase_client import supabase_secret_key, supabase_url

logger = logging.getLogger(__name__)

PasswordCheck = Callable[[str, str], bool]


def check_password(email: str, password: str) -> bool:
    """True when ``password`` is this account's password."""
    if not email or not password:
        return False
    client = create_client(supabase_url(), supabase_secret_key(),
                           ClientOptions(flow_type="implicit", persist_session=False, auto_refresh_token=False))
    try:
        res = client.auth.sign_in_with_password({"email": email, "password": password})
    except Exception as exc:  # wrong password, banned, rate-limited: all "no"
        logger.info("password check refused", extra={"reason": type(exc).__name__})
        return False
    try:
        if res.session:
            client.auth.sign_out({"scope": "local"})  # end only the session this check made
    except Exception:  # noqa: BLE001 - the check itself already succeeded
        logger.warning("could not end the password-check session")
    return True


def get_password_check() -> PasswordCheck:
    return check_password
