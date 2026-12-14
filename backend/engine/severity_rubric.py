"""
backend/engine/severity_rubric.py
=================================
One severity rubric for both sides of calibration: the level wording Jev is
asked with, and the labels of the test alerts it is scored on (2026-12-08).

Why: on ShopFast, AI-written severity examples made Jev worse (46 vs 50 of 77
exactly right), while levels a person rewrote to say what the labels already
meant made it much better (65 vs 55, serious alerts rated too low 6 -> 1).
The lesson is that the level wording must agree with how alerts are labelled.
An AI guessing its own thresholds or examples for a system it has only read
about does not agree with them.

So the levels have a fixed, system-independent skeleton (``LEVEL_TEMPLATES``,
the generic parts of the hand-written ShopFast levels). An AI draft may only
fill three short terms that name this system's own kinds of work
(``TERMS``); everything that decides *which level* stays fixed code:

* ``core``        the customer actions the business exists for
                  (e.g. "bookings or cancellations")
* ``background``  work customers don't wait for (e.g. "reminder emails, report jobs")
* ``protection``  the controls that keep bad actors out (e.g. "sign-in or access checks")

``RULES`` lists the same boundaries in words. The test alerts made from a
profile (``engine.profile_alerts.rubric_alerts``) are labelled by these
rules, never by an AI, so the wording and the labels say the same thing.

Pure functions, no I/O.
"""

from __future__ import annotations

import re

from engine.question_sets import LEVEL_NAMES, MAX_CRITERION, QuestionSetValidationError, service_like_ids

TERMS: tuple[str, ...] = ("core", "background", "protection")
MAX_TERM = 40

#: The words used when no system is known (also the "rubric" experiment arm).
GENERIC_TERMS = {
    "core": "the main customer actions",
    "background": "jobs, email, queues",
    "protection": "security controls",
}

LEVEL_TEMPLATES: tuple[str, ...] = (
    "Low – nothing needs doing: a one-off blip that already recovered, a planned or routine event, or a "
    "warning with no effect on customers or on background work ({background}).",
    "Moderate – something is broken or degraded and needs attention today, though customers are barely "
    "affected: background work ({background}) delayed or failing, errors somewhat above normal, or a problem "
    "whose impact is still unclear.",
    "High – significant customer impact, partial outage: a noticeable share of customers get errors, "
    "timeouts or failed actions (including {core} failing for a smaller or unstated share), or {protection} "
    "under active attack.",
    "Critical – full or near-full outage, or a large failure of the main business function: roughly a fifth "
    "or more of {core} failing, {protection} switched off for everyone, a likely breach, or a key resource "
    "about to run out within minutes.",
)

#: The boundaries the templates draw, by id: (level, situation). Test alerts
#: cite the id in their ``label_basis``.
RULES: dict[str, tuple[int, str]] = {
    "recovered-blip": (0, "a one-off blip that already recovered on its own"),
    "planned-event": (0, "a planned or routine event with no effect"),
    "later-harm": (1, "something that will only cause harm in days or weeks"),
    "background-failing": (1, "background work delayed or failing, customers barely affected"),
    "errors-above-normal": (1, "errors somewhat above normal on a service most customers don't depend on"),
    "core-partial": (2, "the core customer actions failing for a smaller or unstated share"),
    "protection-attacked": (2, "a security control under active attack (still holding)"),
    "core-large": (3, "roughly a fifth or more of the core customer actions failing"),
    "protection-off": (3, "a security control switched off for everyone"),
    "runs-out-minutes": (3, "a key resource about to run out within minutes"),
}

_BAD_TERM = re.compile(r"[0-9%:;\n<>{}`]")


def check_terms(terms: object) -> dict[str, str]:
    """The three terms, cleaned, or QuestionSetValidationError.

    Plain words only: no numbers (a threshold is not the AI's to choose), no
    service ids (the levels describe kinds of work, not single services)."""
    if not isinstance(terms, dict) or set(terms) != set(TERMS):
        raise QuestionSetValidationError([f"severity_terms: must have exactly the keys {', '.join(TERMS)}"])
    out: dict[str, str] = {}
    errors: list[str] = []
    for key in TERMS:
        value = terms[key]
        if not isinstance(value, str) or not value.strip():
            errors.append(f"severity_terms.{key}: must be non-empty text")
            continue
        value = " ".join(value.split()).strip(" .,")
        if len(value) > MAX_TERM:
            errors.append(f"severity_terms.{key}: longer than {MAX_TERM} characters")
        if _BAD_TERM.search(value):
            errors.append(f"severity_terms.{key}: plain words only, no numbers, percentages or punctuation "
                          f"like ':' or ';' ({value[:40]!r})")
        if ids := sorted(service_like_ids(value)):
            errors.append(f"severity_terms.{key}: name the kind of work, not services ({', '.join(ids)})")
        out[key] = value
    if errors:
        raise QuestionSetValidationError(errors)
    return out


def rubric_levels(terms: dict[str, str] | None = None) -> list[str]:
    """The four level texts with ``terms`` filled in (GENERIC_TERMS when None)."""
    filled = check_terms(terms) if terms is not None else dict(GENERIC_TERMS)
    levels = [t.format(**filled) for t in LEVEL_TEMPLATES]
    if too_long := [n for n, lv in zip(LEVEL_NAMES, levels) if len(lv) > MAX_CRITERION]:
        raise QuestionSetValidationError([f"severity_terms: the {', '.join(too_long)} level would be longer "
                                          f"than {MAX_CRITERION} characters; use shorter terms"])
    return levels
