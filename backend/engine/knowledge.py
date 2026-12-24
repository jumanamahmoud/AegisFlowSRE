"""
backend/engine/knowledge.py
============================
How runbooks (FR-11) and similar past incidents (FR-12) are matched to an
incident. Pure functions: no database and no AI service.

Matching uses three things a person can check: the service, the type of
problem (triage category) and the words of the alert. Every match carries its
reasons in plain words. There is deliberately no percentage: the score only
orders the matches, it isn't a probability.
"""

from __future__ import annotations

import re
from urllib.parse import urlsplit

UNKNOWN = "unknown"

#: Words that say nothing about the problem.
_STOPWORDS = frozenset("""
a about after all also an and any are as at be been before but by can customers for from had has have in into is it
its more most new no not now of on one only or other out over reported reporting see service severity since some
still than that the their them then there these they this those to up was were when which while who will with within
without alert alerts incident error errors issue problem value threshold crossed datapoint high low critical moderate
warning firing default production prod test testing
greater less than above below call check close open please
""".split())

_SOURCE_PREFIX = re.compile(r"^\s*(\[[^\]]{1,40}\]\s*)+")
_META_LINE = re.compile(r"^\s*(reported severity|service|severity)\s*:", re.I)
_CAMEL = re.compile(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])")
_WORD = re.compile(r"[a-z][a-z0-9]{2,}")


def _stem(word: str) -> str:
    """Rough singular form, so "timeouts" and "timeout" count as one word."""
    if len(word) > 4 and word.endswith("ies"):
        return word[:-3] + "y"
    if len(word) > 4 and word.endswith("s") and not word.endswith("ss"):
        return word[:-1]
    return word


def words(text: str, service_id: str = "") -> frozenset[str]:
    """The telling words of an alert or a title. The sender's tag, the severity
    and service lines, and the service's own name are left out (the service is
    compared on its own)."""
    lines = [ln for ln in _SOURCE_PREFIX.sub("", text or "").splitlines() if not _META_LINE.match(ln)]
    plain = _CAMEL.sub(" ", "\n".join(lines)).lower()
    own = {_stem(w) for w in _WORD.findall((service_id or "").lower())}
    return frozenset(_stem(w) for w in _WORD.findall(plain) if w not in _STOPWORDS) - own


def overlap(a: frozenset[str], b: frozenset[str]) -> float:
    """0 (nothing shared) to 1 (the same words)."""
    return 2 * len(a & b) / (len(a) + len(b)) if a and b else 0.0


def _shared(a: frozenset[str], b: frozenset[str]) -> str:
    return "Same words: " + ", ".join(sorted(a & b)[:4])


def _name(text: str) -> str:
    """An alert's name as plain words: "PaymentsSlow" and "payments slow" are one."""
    return " ".join(re.findall(r"[a-z0-9]+", _CAMEL.sub(" ", text or "").lower()))


def matching_trigger(triggers: list[str], alert: str) -> str | None:
    """The alert name of a runbook that this alert has: the whole first line, or,
    for names of two words or more, part of it ("PaymentsSlow on eu-west")."""
    lines = _SOURCE_PREFIX.sub("", alert or "").strip().splitlines()
    first = _name(lines[0]) if lines else ""
    for trigger in triggers:
        name = _name(trigger)
        if name and (name == first or (" " in name and f" {name} " in f" {first} ")):
            return trigger
    return None


def _same_page(link: str) -> str | None:
    """A link without what doesn't change the page: capitals in the address, a
    last slash. None when it isn't a usable address."""
    try:
        parts = urlsplit(link.strip())
    except ValueError:
        return None
    query = f"?{parts.query}" if parts.query else ""
    return f"{parts.netloc.lower()}{parts.path.rstrip('/')}{query}#{parts.fragment}"


def linked(runbook: dict, links: list[str]) -> bool:
    """One of the alert's links is the runbook's own link, or its page in AegisFlow."""
    theirs = {page for link in links if (page := _same_page(link))}
    own = _same_page(runbook["url"]) if runbook.get("url") else None
    return own in theirs or any(page.split("#")[0].endswith(f"/runbooks/{runbook.get('id')}") for page in theirs)


def _category(value) -> str | None:
    value = (value or "").strip().lower()
    return value if value and value != UNKNOWN else None


def match_runbook(runbook: dict, incident: dict) -> dict | None:
    """``{"score", "reasons"}``, or None when the runbook doesn't fit.

    A runbook written for other services never fits. One written for this
    service but another type of problem fits only when its title shares words
    with the alert (triage can get the type wrong). One that names this very
    alert fits whatever the type. One the alert itself links to always fits."""
    services = runbook.get("service_ids") or []
    categories = [c.lower() for c in runbook.get("categories") or []]
    service_id, category = incident["service_id"], _category(incident.get("incident_category"))
    grouped = [s for s in services if s in (incident.get("grouped_services") or [])]
    score, reasons = 0.0, []

    if service_id in services:
        score += 3
        reasons.append(f"Written for {service_id}")
    elif grouped:
        score += 2
        reasons.append(f"Written for {grouped[0]}, which is also affected")
    by_link = linked(runbook, incident.get("links") or [])
    if by_link:
        score += 6
        reasons.insert(0, "The alert links to it")
    elif services and not reasons:
        return None

    trigger = matching_trigger(runbook.get("triggers") or [], incident.get("alert") or "")
    if trigger:
        score += 5
        reasons.insert(0, f"For the alert {trigger}")
    elif not services and not categories and not by_link:
        return None  # written for certain alerts only, and this isn't one

    alert_words = words(incident.get("alert") or "", service_id)
    # The known failures it covers say what it is for, as its title does.
    failures = [f["failure"] for f in runbook.get("failures") or [] if f.get("service_id") == service_id]
    title_words = words("\n".join([runbook.get("title") or "", *failures]), service_id)
    common = alert_words & title_words

    if category and category in categories:
        score += 2
        reasons.append(f"For {category} problems")
    elif categories and not trigger and not by_link and not (reasons and (common or category is None)):
        return None
    if common:
        score += min(len(common), 3)
        reasons.append(_shared(alert_words, title_words))
    return {"score": score, "reasons": reasons} if reasons else None


#: What a runbook's checks said about it, in the order it is listed.
_VERDICT_ORDER = {"confirmed": 0, None: 1, "against": 2}
_VERDICT_REASON = {"confirmed": "Its checks point to this problem", "against": "Its checks don't point to this problem"}


def rank_runbooks(runbooks: list[dict], incident: dict, limit: int, verdicts: dict | None = None) -> list[dict]:
    """The best-fitting runbooks: ``{"runbook", "reasons"}``, best first.
    ``verdicts`` (runbook id → "confirmed", "against" or None) comes from
    their checks: confirmed ones go first, those they speak against last."""
    verdicts = verdicts or {}
    found = [(m, rb) for rb in runbooks if not rb.get("archived_at") and (m := match_runbook(rb, incident))]
    found.sort(key=lambda pair: (_VERDICT_ORDER[verdicts.get(pair[1].get("id"))], -pair[0]["score"],
                                 pair[1].get("number") or 0))
    for m, rb in found:
        if verdicts.get(rb.get("id")):
            m["reasons"].insert(0, _VERDICT_REASON[verdicts[rb["id"]]])
    return [{"runbook": rb, "reasons": m["reasons"]} for m, rb in found[:limit]]


#: Below this share of common words, two alerts don't read alike.
_ALIKE = 0.25


def match_incident(past: dict, incident: dict) -> dict | None:
    """``{"score", "strength", "reasons"}``, or None when it isn't similar.

    Similar means: the same alert again; or alike wording on the same service
    or type of problem; or the same service with the same type of problem."""
    service_id = incident["service_id"]
    category = _category(incident.get("incident_category"))
    same_alert = bool(incident.get("fingerprint")) and incident.get("fingerprint") == past.get("fingerprint")
    same_service = past["service_id"] == service_id
    same_category = category is not None and category == _category(past.get("incident_category"))
    mine, theirs = words(incident.get("alert") or "", service_id), words(past.get("alert") or "", past["service_id"])
    share = overlap(mine, theirs)
    alike = share >= _ALIKE
    if not (same_alert or (alike and (same_service or same_category)) or (same_service and same_category)):
        return None

    score, reasons = 0.0, []
    if same_alert:
        score += 5
        reasons.append("The same alert")
    if same_service:
        score += 3
        reasons.append("Same service")
    if same_category:
        score += 2
        article = "an" if category[0] in "aeiou" else "a"
        reasons.append(f"Also {article} {category} problem")
    if alike and not same_alert:
        score += 4 * share
        reasons.append(_shared(mine, theirs))
    strong = same_alert or (same_service and share >= 0.5) or (same_service and same_category and alike)
    return {"score": score, "strength": "strong" if strong else "partial", "reasons": reasons}


def rank_incidents(past: list[dict], incident: dict, limit: int) -> list[dict]:
    """The most similar past incidents: ``{"incident", "strength", "reasons"}``.
    Between equals, one with a recorded fix comes first, then the newest."""
    found = []
    for row in past:
        if row.get("id") == incident.get("id"):
            continue
        m = match_incident(row, incident)
        if m:
            found.append((m, row))
    found.sort(key=lambda pair: pair[1].get("created_at") or "", reverse=True)
    found.sort(key=lambda pair: -(pair[0]["score"] + (1 if pair[1].get("fix") else 0)))
    return [{"incident": row, "strength": m["strength"], "reasons": m["reasons"]} for m, row in found[:limit]]


def runbook_ref(runbook: dict) -> str:
    number = runbook.get("number")
    return f"RB-{number:02d}" if number else "RB"
