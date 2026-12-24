"""
backend/services/ai_feedback.py
================================
What responders' feedback says about the AI (FR-28), for Triage setup › AI
feedback: how often its cause was right, and whether people's corrections
point to a triage threshold that should move.

It only ever suggests. An administrator changes the setting in backend/.env;
nothing here writes one. Each suggestion comes from a direct disagreement
between a person and the triage, and needs at least ``MIN_CASES`` of them.
"""

from __future__ import annotations

import math
from collections import defaultdict

from engine.triage_policy import (
    REASON_LOW_CATEGORY,
    REASON_LOW_SEVERITY,
    TriagePolicy,
)

VERDICTS = ("right", "partly", "wrong")
#: Fewer disagreements than this and nothing is suggested.
MIN_CASES = 3
#: …and they must be at least this share of the cases they came from.
MIN_SHARE = 0.10
#: Lowering a confidence limit needs this many checks, nearly all unchanged.
MIN_CHECKS = 10
CONFIRMED_SHARE = 0.90
#: Never suggest a confidence limit above this: it would send nearly every
#: incident for a check. Mistakes triage was surer of than that are a matter
#: for the triage questions, not the limit.
MAX_CONFIDENCE_LIMIT = 0.80
SERIOUS = ("High", "Critical")


def _catch_half_below(scores: list[float]) -> float:
    """The highest whole hundredth that at least half of ``scores`` reach."""
    ranked = sorted(scores, reverse=True)
    return math.floor(round(ranked[math.ceil(len(ranked) / 2) - 1] * 100, 6)) / 100


def _catch_half_above(scores: list[float]) -> float:
    """The lowest whole hundredth that at least half of ``scores`` are below."""
    ranked = sorted(scores)
    return (math.floor(round(ranked[math.ceil(len(ranked) / 2) - 1] * 100, 6)) + 1) / 100


def verdict_counts(rows: list[dict]) -> dict[str, int]:
    return {v: sum(1 for r in rows if r["verdict"] == v) for v in VERDICTS}


def by_service(rows: list[dict], incidents: dict[str, dict]) -> list[dict]:
    groups: dict[str, list[dict]] = defaultdict(list)
    for r in rows:
        incident = incidents.get(r["incident_id"])
        if incident:
            groups[incident["service_id"]].append(r)
    out = [{"service_id": s, "total": len(rs), **verdict_counts(rs)} for s, rs in groups.items()]
    return sorted(out, key=lambda g: (-g["wrong"], -g["total"], g["service_id"]))


def triage_facts(analyses: list[dict], events: list[dict]) -> dict:
    """The disagreements between people and the triage. ``analyses`` are each
    incident's first one; ``events`` its triage.corrected, triage.reviewed and
    analysis.queued events."""
    corrected: dict[str, list[dict]] = defaultdict(list)
    confirmed: set[str] = set()
    asked: set[str] = set()
    for e in events:
        payload, incident_id = e.get("payload") or {}, e.get("incident_id")
        if e["event_type"] == "triage.corrected":
            corrected[incident_id].append(payload)
        elif e["event_type"] == "triage.reviewed":
            confirmed.add(incident_id)
        elif e["event_type"] == "analysis.queued" and payload.get("force_ai"):
            asked.add(incident_id)

    def changed(incident_id: str, field: str) -> bool:
        return any((c.get("from") or {}).get(field) != (c.get("to") or {}).get(field)
                   for c in corrected.get(incident_id, []))

    facts: dict = {"skipped": 0, "missed": []}
    for field in ("category", "severity"):
        facts[field] = {"sure": 0, "sure_wrong": [], "unsure_checked": 0, "unsure_changed": 0}
    for a in analyses:
        incident_id = a["incident_id"]
        if a.get("analysis_source") == "skipped":
            facts["skipped"] += 1
            raised = any((c.get("to") or {}).get("severity") in SERIOUS and
                         (c.get("from") or {}).get("severity") not in SERIOUS for c in corrected.get(incident_id, []))
            if raised or incident_id in asked:
                facts["missed"].append(float(a.get("escalation_noul") or 0))
        reasons = a.get("review_reasons") or []
        for field, reason in (("category", REASON_LOW_CATEGORY), ("severity", REASON_LOW_SEVERITY)):
            confidence, f = a.get(f"{field}_confidence"), facts[field]
            if confidence is None:
                continue
            if reason in reasons:
                if incident_id in confirmed or incident_id in corrected:
                    f["unsure_checked"] += 1
                    f["unsure_changed"] += changed(incident_id, field)
            else:
                f["sure"] += 1
                if changed(incident_id, field):
                    f["sure_wrong"].append(float(confidence))
    return facts


def suggestions(facts: dict, policy: TriagePolicy) -> list[dict]:
    out = []

    def suggest(setting: str, name: str, current: float, value: float, why: str) -> None:
        out.append({"setting": setting, "name": name, "current": current, "suggested": round(value, 2), "why": why})

    missed, skipped = facts["missed"], facts["skipped"]
    if len(missed) >= MIN_CASES and len(missed) / skipped >= MIN_SHARE:
        value = _catch_half_below(missed)
        caught = sum(1 for s in missed if s >= value)
        if 0 < value < policy.escalation_threshold:
            suggest("AEGIS_ESCALATION_THRESHOLD", "Escalation threshold", policy.escalation_threshold, value,
                    f"The AI was skipped on {skipped} incidents, and on {len(missed)} of them a person asked for it "
                    f"or raised the severity to High or Critical. {value:.2f} would have caught {caught}.")

    for field, setting, name, current in (
        ("category", "AEGIS_MIN_CATEGORY_CONFIDENCE", "Lowest confidence in the category",
         policy.min_category_confidence),
        ("severity", "AEGIS_MIN_SEVERITY_CONFIDENCE", "Lowest confidence in the severity",
         policy.min_severity_confidence),
    ):
        f = facts[field]
        wrong = f["sure_wrong"]
        if len(wrong) >= MIN_CASES and len(wrong) / f["sure"] >= MIN_SHARE:
            value = _catch_half_above(wrong)
            caught = sum(1 for s in wrong if s < value)
            if current < value <= MAX_CONFIDENCE_LIMIT:
                suggest(setting, name, current, value,
                        f"Triage was sure of the {field} on {f['sure']} incidents, and people changed it on "
                        f"{len(wrong)}. {value:.2f} would have sent {caught} of those for a check.")
        elif f["unsure_checked"] >= MIN_CHECKS:
            unchanged = f["unsure_checked"] - f["unsure_changed"]
            value = round(current - 0.05, 2)
            if unchanged / f["unsure_checked"] >= CONFIRMED_SHARE and value > 0:
                suggest(setting, name, current, value,
                        f"People checked {f['unsure_checked']} incidents with an unsure {field} and left it as it was "
                        f"on {unchanged}. A slightly lower limit would ask for fewer checks.")
    return out
