"""
backend/engine/question_sets.py
================================
Versioned triage question sets (docs/tailored-triage-design.md).

A *question set* is the wording of the three Jev questions. Only the wording
can change between versions; the structure is fixed because the rest of
AegisFlow depends on it:

* ``incident_category`` (Choice) with exactly the ids in ``CATEGORY_IDS``,
  always including ``unknown`` (FR-14: unknown -> human review)
* ``severity`` (Score) with exactly 4 levels, Low -> Critical
* ``needs_escalation`` (Noul)

Version 0 is the built-in set below. It is used whenever no other version is
active, or when the active version can't be loaded, so triage never stops
because of this feature.

The spec is plain JSON (stored in ``public.triage_question_sets.questions``)::

    {
      "incident_category": {"instructions": "...", "criteria": {"infrastructure": "...", ...}},
      "severity": {"instructions": "...", "levels": ["Low - ...", "Moderate - ...", "High - ...", "Critical - ..."]},
      "needs_escalation": {"instructions": "..."}
    }
"""

from __future__ import annotations

import copy
import logging
import re
import threading
import time
from dataclasses import dataclass, field
from typing import Callable, Iterable

from engine.prompt_safety import detect_injection

logger = logging.getLogger(__name__)

CATEGORY_IDS: tuple[str, ...] = ("infrastructure", "application", "database", "dependency", "security", "unknown")
LEVEL_NAMES: tuple[str, ...] = ("Low", "Moderate", "High", "Critical")

MAX_INSTRUCTIONS = 600
MAX_CRITERION = 300

BUILTIN_VERSION = 0

BUILTIN_SPEC: dict = {
    "incident_category": {
        "instructions": "Based on `alert`, what is the primary category of this incident?",
        "criteria": {
            "infrastructure": "Hardware, network, or cloud-provider failure.",
            "application": "Bug or regression in application code.",
            "database": "Database connectivity, query, or data-integrity issue.",
            "dependency": "A downstream third-party or internal service is failing.",
            "security": "Potential breach, DDoS, or abnormal access pattern.",
            "unknown": "Cannot be determined from the available information.",
        },
    },
    "severity": {
        "instructions": (
            "How severe is the incident described in `alert`? "
            "Consider customer impact, revenue loss, and blast radius."
        ),
        "levels": [
            "Low – minor impact, no customer-facing disruption.",
            "Moderate – degraded experience for some users.",
            "High – significant customer impact, partial outage.",
            "Critical – full or near-full outage with major business impact.",
        ],
    },
    "needs_escalation": {
        "instructions": (
            "Does `alert` describe a situation that requires immediate escalation "
            "to the incident response team right now, without waiting for further diagnosis?"
        ),
    },
}


class QuestionSetValidationError(ValueError):
    """The spec doesn't have the fixed shape. ``errors`` lists every problem."""

    def __init__(self, errors: list[str]) -> None:
        super().__init__("; ".join(errors))
        self.errors = errors


@dataclass(frozen=True)
class QuestionSet:
    version: int
    spec: dict = field(repr=False)

    @property
    def builtin(self) -> bool:
        return self.version == BUILTIN_VERSION


BUILTIN = QuestionSet(BUILTIN_VERSION, BUILTIN_SPEC)


# ---------------------------------------------------------------------------
# Validation
# ---------------------------------------------------------------------------

# Tokens that look like a service id ("payment-service", "orders-db"). Used to
# stop a draft from mentioning services that don't exist in this system.
_SERVICE_LIKE = re.compile(
    r"\b[a-z0-9]+(?:-[a-z0-9]+)*-(?:service|svc|db|database|api|queue|cache|gateway|worker|cluster|proxy)\b"
)
# The `unknown` category must keep meaning "can't tell", or the review rule breaks.
_UNKNOWN_MEANING = re.compile(r"determin|unclear|not enough|insufficient|can.?t tell|ambiguous", re.I)


def normalize_dashes(text: str) -> str:
    """Look-alike dashes inside words ("payment‑db" with U+2011) become "-".
    The " – " between a severity name and its meaning is left alone."""
    return re.sub(r"(?<=\w)[‐-–−﹣－](?=\w)", "-", text)


def service_like_ids(text: str) -> set[str]:
    """Every token in ``text`` that looks like a service id ("orders-db")."""
    return {m.group(0) for m in _SERVICE_LIKE.finditer(normalize_dashes(text))}


def _text(errors: list[str], path: str, value, limit: int) -> str | None:
    if not isinstance(value, str) or not value.strip():
        errors.append(f"{path}: must be non-empty text")
        return None
    # Models often write ids with look-alike dashes, which would slip past
    # the service check: use a plain "-" inside words.
    value = normalize_dashes(value.strip())
    if len(value) > limit:
        errors.append(f"{path}: longer than {limit} characters")
    return value


def _exact_keys(errors: list[str], path: str, obj, keys: Iterable[str]) -> bool:
    if not isinstance(obj, dict):
        errors.append(f"{path}: must be an object")
        return False
    expected, actual = set(keys), set(obj)
    if missing := sorted(expected - actual):
        errors.append(f"{path}: missing {', '.join(missing)}")
    if extra := sorted(actual - expected):
        errors.append(f"{path}: unexpected {', '.join(extra)}")
    return not (expected - actual)


def validate_spec(spec, known_service_ids: Iterable[str] | None = None) -> dict:
    """Check a spec has exactly the fixed shape and return a cleaned copy.

    ``known_service_ids``: when given, any service-like id in the text must be
    one of them (so a draft can't invent services).
    Raises ``QuestionSetValidationError`` listing every problem.
    """
    errors: list[str] = []
    if not _exact_keys(errors, "questions", spec, ("incident_category", "severity", "needs_escalation")):
        raise QuestionSetValidationError(errors)

    clean: dict = {}
    texts: list[tuple[str, str]] = []

    cat = spec["incident_category"]
    if _exact_keys(errors, "incident_category", cat, ("instructions", "criteria")):
        instr = _text(errors, "incident_category.instructions", cat["instructions"], MAX_INSTRUCTIONS)
        criteria = cat["criteria"]
        clean_criteria: dict[str, str] = {}
        if _exact_keys(errors, "incident_category.criteria", criteria, CATEGORY_IDS):
            for cid in CATEGORY_IDS:
                value = _text(errors, f"incident_category.criteria.{cid}", criteria[cid], MAX_CRITERION)
                if value is not None:
                    clean_criteria[cid] = value
                    texts.append((f"incident_category.criteria.{cid}", value))
            unknown = clean_criteria.get("unknown")
            if unknown is not None and not _UNKNOWN_MEANING.search(unknown):
                errors.append("incident_category.criteria.unknown: must still mean the category can't be determined")
        if instr is not None:
            texts.append(("incident_category.instructions", instr))
        clean["incident_category"] = {"instructions": instr, "criteria": clean_criteria}

    sev = spec["severity"]
    if _exact_keys(errors, "severity", sev, ("instructions", "levels")):
        instr = _text(errors, "severity.instructions", sev["instructions"], MAX_INSTRUCTIONS)
        levels = sev["levels"]
        clean_levels: list[str] = []
        if not isinstance(levels, list) or len(levels) != len(LEVEL_NAMES):
            errors.append(f"severity.levels: must be a list of exactly {len(LEVEL_NAMES)} levels")
        else:
            for i, (name, value) in enumerate(zip(LEVEL_NAMES, levels)):
                value = _text(errors, f"severity.levels[{i}]", value, MAX_CRITERION)
                if value is None:
                    continue
                if not value.lower().startswith(name.lower()):
                    errors.append(f"severity.levels[{i}]: must start with '{name}' (levels are Low, Moderate, High, Critical in order)")
                clean_levels.append(value)
                texts.append((f"severity.levels[{i}]", value))
        if instr is not None:
            texts.append(("severity.instructions", instr))
        clean["severity"] = {"instructions": instr, "levels": clean_levels}

    esc = spec["needs_escalation"]
    if _exact_keys(errors, "needs_escalation", esc, ("instructions",)):
        instr = _text(errors, "needs_escalation.instructions", esc["instructions"], MAX_INSTRUCTIONS)
        if instr is not None:
            texts.append(("needs_escalation.instructions", instr))
        clean["needs_escalation"] = {"instructions": instr}

    # Text that reads like instructions to an AI ("ignore previous...") has no
    # place in triage wording: it would be sent to Jev with every alert.
    for path, value in texts:
        if signals := detect_injection(value):
            errors.append(f"{path}: contains instruction-like text ({signals[0]!r})")

    if known_service_ids is not None:
        known = {s.lower() for s in known_service_ids}
        for path, value in texts:
            unknown_ids = sorted(service_like_ids(value) - known)
            if unknown_ids:
                errors.append(f"{path}: mentions services not in this system: {', '.join(unknown_ids)}")

    if errors:
        raise QuestionSetValidationError(errors)
    return clean


def diff_specs(old: dict, new: dict) -> list[dict]:
    """Every wording that differs: [{"field": ..., "before": ..., "after": ...}]."""

    def flat(spec: dict) -> dict[str, str]:
        out = {
            "incident_category.instructions": spec["incident_category"]["instructions"],
            "severity.instructions": spec["severity"]["instructions"],
            "needs_escalation.instructions": spec["needs_escalation"]["instructions"],
        }
        for cid, text in spec["incident_category"]["criteria"].items():
            out[f"incident_category.criteria.{cid}"] = text
        for i, text in enumerate(spec["severity"]["levels"]):
            out[f"severity.levels[{i}]"] = text
        return out

    a, b = flat(old), flat(new)
    return [{"field": k, "before": a.get(k), "after": b.get(k)} for k in a if a.get(k) != b.get(k)]


def build_questions(spec: dict) -> dict:
    """Turn a validated spec into the typesafe_sdk question objects for system_one."""
    from typesafe_sdk import Choice, Noul, Score  # deferred: tests stub the SDK

    return {
        "incident_category": Choice(
            instructions=spec["incident_category"]["instructions"],
            criteria=dict(spec["incident_category"]["criteria"]),
        ),
        "severity": Score(
            instructions=spec["severity"]["instructions"],
            criteria=list(spec["severity"]["levels"]),
        ),
        "needs_escalation": Noul(instructions=spec["needs_escalation"]["instructions"]),
    }


# ---------------------------------------------------------------------------
# The active version
# ---------------------------------------------------------------------------

ACTIVE_CACHE_SECONDS = 60.0

_source: Callable[[], QuestionSet | None] | None = None
_cache: tuple[float, QuestionSet] | None = None
_lock = threading.Lock()


def configure_active_source(source: Callable[[], QuestionSet | None] | None) -> None:
    """Where to read the active version from (the API sets this at startup).

    Without a source (scripts, tests) the built-in version is always used.
    """
    global _source, _cache
    with _lock:
        _source, _cache = source, None


def clear_active_cache() -> None:
    global _cache
    with _lock:
        _cache = None


def active_question_set(now: Callable[[], float] = time.monotonic) -> QuestionSet:
    """The question set triage should use right now (cached briefly)."""
    global _cache
    with _lock:
        source, cached = _source, _cache
    if source is None:
        return BUILTIN
    if cached and cached[0] > now():
        return cached[1]

    try:
        loaded = source()
        result = BUILTIN if loaded is None else QuestionSet(loaded.version, validate_spec(copy.deepcopy(loaded.spec)))
    except Exception:
        # Never block triage: fall back to the built-in questions.
        logger.warning("could not load the active question set; using built-in version 0", exc_info=True)
        result = BUILTIN

    with _lock:
        _cache = (now() + ACTIVE_CACHE_SECONDS, result)
    return result
