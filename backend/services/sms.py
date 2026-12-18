"""
backend/services/sms.py
=======================
Text messages for Critical pages (FR-22), sent through Twilio's REST API with
httpx (no Twilio package needed). Configure in backend/.env:

    TWILIO_ACCOUNT_SID   starts with AC
    TWILIO_AUTH_TOKEN    from the Twilio console
    TWILIO_FROM          the Twilio number texts come from, e.g. +15005550006

A Twilio trial account only texts numbers verified in the Twilio console.
Without these settings nothing is sent; the page still goes out by email,
Slack and the dashboard, and the timeline says no text was sent.

Phone numbers are stored in international (E.164) form: "+", the country
code, then the number, e.g. +447700900123. They are never written to logs.
"""

from __future__ import annotations

import logging
import os
import re
import time
from collections.abc import Callable

import httpx

logger = logging.getLogger(__name__)

_E164 = re.compile(r"^\+[1-9]\d{7,14}$")
TWILIO_API = "https://api.twilio.com/2010-04-01"


def normalise_phone(raw: str) -> str | None:
    """"+44 7700 900-123" -> "+447700900123"; None if it isn't a full
    international number. A leading 00 counts as +."""
    text = re.sub(r"[\s\-().]", "", raw or "")
    if text.startswith("00"):
        text = "+" + text[2:]
    return text if _E164.match(text) else None


def sms_configured() -> bool:
    return all(os.environ.get(k, "").strip() for k in ("TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM"))


_ACCOUNT_TYPE: dict[str, tuple[float, str | None]] = {}
ACCOUNT_TYPE_TTL = 3600.0


def sms_account_type(*, transport: httpx.BaseTransport | None = None, now: Callable[[], float] = time.monotonic) -> str | None:
    """"trial" or "full", as Twilio reports the account, or None when it can't be
    told. Asked at most once an hour; it never raises."""
    if not sms_configured():
        return None
    sid = os.environ["TWILIO_ACCOUNT_SID"].strip()
    cached = _ACCOUNT_TYPE.get(sid)
    if cached and now() - cached[0] < ACCOUNT_TYPE_TTL:
        return cached[1]
    kind: str | None = None
    try:
        with httpx.Client(timeout=5, transport=transport) as client:
            response = client.get(f"{TWILIO_API}/Accounts/{sid}.json", auth=(sid, os.environ["TWILIO_AUTH_TOKEN"].strip()))
        if response.status_code < 300:
            kind = str((response.json() or {}).get("type") or "").lower() or None
    except Exception as exc:  # noqa: BLE001 - the page works without it
        logger.warning("couldn't read the Twilio account type", extra={"reason": type(exc).__name__})
    _ACCOUNT_TYPE[sid] = (now(), kind)
    return kind


def send_sms(to: str, body: str, *, transport: httpx.BaseTransport | None = None) -> bool:
    """Send one text. Returns False, and logs why (never the number), when it
    can't; it never raises."""
    number = normalise_phone(to)
    if not number or not sms_configured():
        return False
    sid = os.environ["TWILIO_ACCOUNT_SID"].strip()
    try:
        with httpx.Client(timeout=15, transport=transport) as client:
            response = client.post(
                f"{TWILIO_API}/Accounts/{sid}/Messages.json",
                auth=(sid, os.environ["TWILIO_AUTH_TOKEN"].strip()),
                data={"From": os.environ["TWILIO_FROM"].strip(), "To": number, "Body": body[:600]},
            )
        if response.status_code >= 300:
            code = (response.json() or {}).get("code") if response.headers.get("content-type", "").startswith(
                "application/json") else None
            logger.warning("text message not sent", extra={"status": response.status_code, "twilio_code": code})
            return False
        return True
    except Exception as exc:  # noqa: BLE001 - a failed text must not break paging
        logger.warning("text message not sent", extra={"reason": type(exc).__name__})
        return False


Texter = Callable[[str, str], bool]
