"""
backend/engine/gate_explain.py
===============================
Why a calibration gate failed, alert by alert, in words a person can act on.

``explain_gate`` reads a finished calibration (engine.calibration
``compare_question_sets`` output) and returns, for every alert behind a gate
failure: what was expected, what each version answered, the service facts Jev
had, the likely reasons and what to do next. Pure functions, no I/O.
"""

from __future__ import annotations

from engine.question_sets import service_like_ids
from engine.triage_policy import TriagePolicy

#: An escalation score this close to the threshold counts as a boundary case.
BOUNDARY_MARGIN = 0.1

ACTIONS = {
    "relabel": "Check the alert's expected label; relabel or leave it out if it is wrong, then re-run calibration.",
    "wording": "Adjust the question wording in the editor (start a new version from this one) and calibrate again.",
    "profile": "Add the service, its dependencies or its failure modes to the system profile, then upload it again.",
    "alert_text": "Make the alert text say what failed, or add a clearer sample alert to the profile.",
    "rerun": "Run the calibration again; Jev didn't answer every alert.",
}


def _answer(r: dict | None, policy: TriagePolicy) -> dict | None:
    if r is None:
        return None
    d = policy.decide(r)
    return {
        "category": r.get("incident_category"), "severity": r.get("severity_score"),
        "escalation": r.get("escalation_noul"), "category_confidence": r.get("category_confidence"),
        "severity_confidence": r.get("severity_confidence"), "run_ai": d.run_ai,
        "needs_review": d.needs_review, "decision": d.explanation,
    }


def _criteria_naming(service_id: str, spec: dict | None) -> list[str]:
    criteria = ((spec or {}).get("incident_category") or {}).get("criteria") or {}
    return sorted(c for c, text in criteria.items() if service_id.lower() in service_like_ids(text or ""))


def explain_gate(calibration: dict, *, alerts: list[dict] | None = None, facts: dict | None = None,
                 candidate_spec: dict | None = None, profile_services: set[str] | None = None) -> dict:
    """``{"passed", "failures", "alerts": [...], "actions": [...]}``.

    ``alerts``: the labelled alerts with their text and source; ``facts``:
    service id -> the facts Jev was given; ``profile_services``: the profile's
    service ids (None when there is no profile).
    """
    gate = calibration.get("gate") or {}
    p = calibration.get("policy") or {}
    policy = TriagePolicy(**{k: p[k] for k in ("severity_threshold", "escalation_threshold",
                                               "min_category_confidence", "min_severity_confidence") if k in p})
    results = calibration.get("results") or {}
    cand = {r["id"]: r for r in results.get("candidate") or []}
    base = {r["id"]: r for r in results.get("baseline") or []}
    by_id = {a["id"]: a for a in alerts or []}
    facts = facts or {}
    cm = (calibration.get("candidate") or {}).get("metrics") or {}

    flagged: dict[str, list[str]] = {}
    for i in cm.get("missed_serious") or []:
        flagged.setdefault(i, []).append("missed_serious")
    for i in cm.get("unknown_not_reviewed") or []:
        flagged.setdefault(i, []).append("unknown_not_reviewed")
    if any("right category" in f for f in gate.get("failures") or []):
        for i, c in cand.items():
            if c["incident_category"] != c["expected_category"]:
                flagged.setdefault(i, []).append("category_wrong")
    for i in calibration.get("failed_samples") or {}:
        flagged.setdefault(i, []).append("no_answer")

    explained = []
    actions: list[str] = []
    for i, kinds in flagged.items():
        a = by_id.get(i, {})
        c, b = cand.get(i), base.get(i)
        sid = a.get("service_id") or (c or b or {}).get("service_id")
        reasons: list[str] = []
        todo: list[str] = []
        if profile_services is not None and sid not in profile_services:
            reasons.append(f"Unmatched service: {sid} isn't in the system profile, so Jev got no facts about it.")
            todo.append("profile")
        elif sid and not facts.get(sid):
            reasons.append(f"Missing service context: Jev had no tier, purpose or dependencies for {sid}.")
            todo.append("profile")
        if "no_answer" in kinds:
            reasons.append(f"Jev didn't answer: {(calibration.get('failed_samples') or {}).get(i, 'no answer')}.")
            todo.append("rerun")
        if c and "missed_serious" in kinds:
            esc = c.get("escalation_noul") or 0.0
            if esc < policy.escalation_threshold <= esc + BOUNDARY_MARGIN:
                reasons.append(f"Threshold boundary: escalation {esc:.2f} is just under {policy.escalation_threshold}, "
                               f"and severity {c.get('severity_score')} is under {policy.severity_threshold}.")
            else:
                reasons.append(f"Rated as not serious: severity {c.get('severity_score')} and escalation {esc:.2f}, "
                               f"but it is labelled {a.get('expected_severity', c.get('expected_severity'))} "
                               f"(High or Critical).")
            if b and policy.decide(b).run_ai:
                reasons.append("The reference wording sent this alert to the AI, so the new wording caused the miss.")
                todo.append("wording")
            todo.append("relabel")
        if c and "unknown_not_reviewed" in kinds:
            reasons.append(f"Ambiguous alert read with confidence: filed as {c.get('incident_category')} "
                           f"(confidence {c.get('category_confidence') or 0:.2f}) instead of going to review.")
            named = _criteria_naming(sid or "", candidate_spec) if sid else []
            if named:
                reasons.append(f"The category criteria for {', '.join(named)} name {sid}, which may pull vague "
                               f"alerts on it into that category.")
            todo += ["wording", "alert_text"]
        if c and "category_wrong" in kinds:
            if b and b["incident_category"] == b["expected_category"]:
                reasons.append(f"Wrong category: filed as {c['incident_category']} instead of "
                               f"{c['expected_category']}; version {(calibration.get('baseline') or {}).get('version')} "
                               f"got it right.")
            else:
                reasons.append(f"Wrong category: filed as {c['incident_category']} instead of "
                               f"{c['expected_category']}.")
            todo += ["wording", "relabel"]
        if a.get("source") == "derived":
            reasons.append(f"The label was derived automatically ({a.get('label_basis', 'rule-based')}); "
                           f"check it fits this system.")
            todo.append("relabel")
        elif a.get("source") == "standard":
            reasons.append("This is a standard alert written for another example system; check it fits.")
            todo.append("relabel")
        todo = list(dict.fromkeys(todo))
        actions += todo
        explained.append({
            "id": i, "service_id": sid, "alert": a.get("alert"), "source": a.get("source"),
            "label_basis": a.get("label_basis"), "kinds": kinds,
            "expected": {"category": a.get("expected_category", (c or b or {}).get("expected_category")),
                         "severity": a.get("expected_severity", (c or b or {}).get("expected_severity"))},
            "candidate": _answer(c, policy), "baseline": _answer(b, policy), "facts": facts.get(sid) if sid else None,
            "reasons": reasons, "actions": [ACTIONS[t] for t in todo],
        })
    order = {"no_answer": 0, "missed_serious": 1, "unknown_not_reviewed": 2, "category_wrong": 3}
    explained.sort(key=lambda e: (min(order[k] for k in e["kinds"]), e["id"]))
    if not explained and not gate.get("passed", True):
        actions.append("wording")
    return {"passed": bool(gate.get("passed")), "failures": gate.get("failures") or [], "alerts": explained,
            "actions": [ACTIONS[t] for t in dict.fromkeys(actions)]}
