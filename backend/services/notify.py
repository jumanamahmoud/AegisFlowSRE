"""
backend/services/notify.py
===========================
Emails AegisFlow sends itself (as opposed to the sign-in emails Supabase
sends). Today: telling every active administrator when someone gains or loses
administrator rights, so a change nobody expected is noticed.

Uses plain SMTP from the standard library. Configure in backend/.env (the same
Gmail account and App password as Supabase's custom SMTP works):

    SMTP_HOST      e.g. smtp.gmail.com
    SMTP_PORT      587 (STARTTLS, default) or 465 (SSL)
    SMTP_USER      the account to sign in as
    SMTP_PASSWORD  its App password
    SMTP_FROM      optional, e.g. "AegisFlow <you@gmail.com>" (defaults to SMTP_USER)

Without SMTP_HOST nothing is emailed; the change is still on the audit trail
and on the Admin page's "Administrator changes" list.
"""

from __future__ import annotations

import logging
import os
import smtplib
import ssl
from email.message import EmailMessage

logger = logging.getLogger(__name__)


def mail_configured() -> bool:
    return bool(os.environ.get("SMTP_HOST", "").strip())


def send_mail(to: list[str], subject: str, body: str) -> bool:
    """Send one plain-text email to ``to`` (as Bcc). Returns False, and logs
    why, when it can't; it never raises (callers run it in the background)."""
    recipients = sorted({a for a in to if a})
    if not recipients or not mail_configured():
        return False
    host = os.environ["SMTP_HOST"].strip()
    port = int(os.environ.get("SMTP_PORT", "587") or 587)
    user = os.environ.get("SMTP_USER", "").strip()
    password = os.environ.get("SMTP_PASSWORD", "")
    sender = os.environ.get("SMTP_FROM", "").strip() or user
    msg = EmailMessage()
    msg["Subject"], msg["From"], msg["To"] = subject, sender, sender
    msg["Bcc"] = ", ".join(recipients)
    msg.set_content(body)
    try:
        context = ssl.create_default_context()
        if port == 465:
            with smtplib.SMTP_SSL(host, port, context=context, timeout=20) as smtp:
                smtp.login(user, password) if user else None
                smtp.send_message(msg)
        else:
            with smtplib.SMTP(host, port, timeout=20) as smtp:
                smtp.starttls(context=context)
                smtp.login(user, password) if user else None
                smtp.send_message(msg)
        return True
    except Exception as exc:  # noqa: BLE001 - a failed notice must not break anything
        logger.warning("notification email not sent", extra={"reason": type(exc).__name__})
        return False
