"""
backend/engine/calibration.py
==============================
Measure how well the triage rule (engine/triage_policy.py) works on labelled
sample alerts, and search for better thresholds (Phase 4: "calibrate the
triage thresholds on 20 sample alerts").

Pure functions over already-collected Jev results, so the scoring is tested
without calling Jev; scripts/calibrate_triage.py collects the results and
writes the report.

What "better" means, in priority order:
1. **No missed serious alerts**: an alert labelled High or Critical must
   never skip the AI analysis. This is the costly mistake (spec, Section 13:
   "serious incident skipped").
2. **Unknown alerts reach a human**: an alert labelled "unknown" must be
   flagged for review (FR-14).
3. **Little wasted effort**: few AI runs on low-risk alerts and few reviews.
4. Ties go to the setting closest to the current one (fewer surprises).
"""

from __future__ import annotations

import logging
import math
from dataclasses import asdict, dataclass
from itertools import product

from engine.triage_policy import TriagePolicy

logger = logging.getLogger(__name__)

SEVERITY_NAMES = {0: "Low", 1: "Moderate", 2: "High", 3: "Critical"}

DEFAULT_GRID = {
    "severity_threshold": [1, 2, 3],
    "escalation_threshold": [0.3, 0.4, 0.5, 0.6, 0.7],
    "min_category_confidence": [0.0, 0.4, 0.5, 0.6, 0.7, 0.8],
    "min_severity_confidence": [0.0, 0.4, 0.5, 0.6, 0.7, 0.8],
}


@dataclass
class Metrics:
    total: int
    category_correct: int
    severity_exact: int
    severity_within_one: int
    ai_runs: int
    reviews: int
    missed_serious: list[str]
    unnecessary_ai: list[str]
    unknown_not_reviewed: list[str]

    @property
    def cost(self) -> int:
        return len(self.unnecessary_ai) + self.reviews

    def as_dict(self) -> dict:
        return {**asdict(self), "cost": self.cost}


def evaluate(results: list[dict], policy: TriagePolicy) -> Metrics:
    """``results``: one dict per sample with id, expected_category,
    expected_severity and Jev's incident_category, severity_score,
    escalation_noul, category_confidence, severity_confidence."""
    m = Metrics(len(results), 0, 0, 0, 0, 0, [], [], [])
    for r in results:
        decision = policy.decide(r)
        serious = r["expected_severity"] >= 2
        m.category_correct += r["incident_category"] == r["expected_category"]
        m.severity_exact += r["severity_score"] == r["expected_severity"]
        m.severity_within_one += abs(r["severity_score"] - r["expected_severity"]) <= 1
        m.ai_runs += decision.run_ai
        m.reviews += decision.needs_review
        if serious and not decision.run_ai:
            m.missed_serious.append(r["id"])
        if not serious and decision.run_ai and not decision.needs_review:
            m.unnecessary_ai.append(r["id"])
        if r["expected_category"] == "unknown" and not decision.needs_review:
            m.unknown_not_reviewed.append(r["id"])
    return m


def _distance(a: TriagePolicy, b: TriagePolicy) -> float:
    return (abs(a.severity_threshold - b.severity_threshold)
            + abs(a.escalation_threshold - b.escalation_threshold) * 10
            + abs(a.min_category_confidence - b.min_category_confidence) * 10
            + abs(a.min_severity_confidence - b.min_severity_confidence) * 10)


def rank_key(metrics: Metrics, policy: TriagePolicy, current: TriagePolicy) -> tuple:
    return (len(metrics.missed_serious), len(metrics.unknown_not_reviewed), metrics.cost,
            round(_distance(policy, current), 6))


def sweep(results: list[dict], current: TriagePolicy, grid: dict | None = None) -> list[tuple[TriagePolicy, Metrics]]:
    """Every threshold combination in ``grid``, best first."""
    grid = grid or DEFAULT_GRID
    keys = list(grid)
    scored = []
    for values in product(*(grid[k] for k in keys)):
        policy = TriagePolicy(**dict(zip(keys, values)))
        scored.append((policy, evaluate(results, policy)))
    scored.sort(key=lambda pm: rank_key(pm[1], pm[0], current))
    return scored


def _pct(n: int, total: int) -> str:
    return f"{n}/{total} ({100 * n / total:.0f}%)" if total else "0/0"


def _policy_line(p: TriagePolicy) -> str:
    return (f"severity >= {p.severity_threshold}, escalation >= {p.escalation_threshold}, "
            f"category confidence < {p.min_category_confidence} → review, "
            f"severity confidence < {p.min_severity_confidence} → review")


def _metrics_rows(m: Metrics) -> list[str]:
    t = m.total
    return [
        f"| Category correct | {_pct(m.category_correct, t)} |",
        f"| Severity exact | {_pct(m.severity_exact, t)} |",
        f"| Severity within one level | {_pct(m.severity_within_one, t)} |",
        f"| **Serious alerts that skipped AI** (must be 0) | **{len(m.missed_serious)}** "
        f"{('(' + ', '.join(m.missed_serious) + ')') if m.missed_serious else ''} |",
        f"| Unknown alerts not sent to review | {len(m.unknown_not_reviewed)} "
        f"{('(' + ', '.join(m.unknown_not_reviewed) + ')') if m.unknown_not_reviewed else ''} |",
        f"| AI runs | {_pct(m.ai_runs, t)} |",
        f"| AI runs on low-risk alerts without review | {len(m.unnecessary_ai)} |",
        f"| Sent to human review | {_pct(m.reviews, t)} |",
    ]


def render_report(results: list[dict], current: TriagePolicy, ranked: list[tuple[TriagePolicy, Metrics]],
                  *, model: str, run_at: str, top: int = 5) -> str:
    cur = evaluate(results, current)
    best_policy, best = ranked[0]
    same = best_policy == current
    lines = [
        "# Triage calibration report",
        "",
        f"Run: {run_at} · Jev model: `{model}` · {len(results)} labelled sample alerts "
        "(`backend/samples/calibration/alerts.json`)",
        "",
        "Re-run with `python -m scripts.calibrate_triage` (calls Jev once per alert), or "
        "`python -m scripts.calibrate_triage --from-results <results.json>` to re-score "
        "without new calls.",
        "",
        "## Summary",
        "",
        f"- Current rule: {_policy_line(current)}",
        f"- Recommended: {_policy_line(best_policy)}" + (" (same as current)" if same else ""),
        f"- Serious alerts that would skip the AI analysis: **{len(cur.missed_serious)}** with the "
        f"current rule, **{len(best.missed_serious)}** with the recommended one.",
        "",
        "Labels are a responder's judgement, not ground truth; 20 alerts is a small "
        "sample, so treat the recommendation as a starting point to discuss.",
        "",
        "## Current vs recommended",
        "",
        "| Measure | Current | Recommended |",
        "|---|---|---|",
    ]
    for c_row, b_row in zip(_metrics_rows(cur), _metrics_rows(best)):
        label, c_val = c_row.strip("|").split("|", 1)
        _, b_val = b_row.strip("|").split("|", 1)
        lines.append(f"|{label}|{c_val.strip()} | {b_val.strip()} |")

    if not same:
        lines += ["", "To apply the recommendation, set in `backend/.env`:", "", "```",
                  f"AEGIS_SEVERITY_THRESHOLD={best_policy.severity_threshold}",
                  f"AEGIS_ESCALATION_THRESHOLD={best_policy.escalation_threshold}",
                  f"AEGIS_MIN_CATEGORY_CONFIDENCE={best_policy.min_category_confidence}",
                  f"AEGIS_MIN_SEVERITY_CONFIDENCE={best_policy.min_severity_confidence}", "```"]

    lines += ["", f"## Top {top} settings tried ({len(ranked)} in total)", "",
              "| Severity ≥ | Escalation ≥ | Min cat. conf. | Min sev. conf. | Missed serious | "
              "Unknown not reviewed | AI runs | Reviews |",
              "|---|---|---|---|---|---|---|---|"]
    for p, m in ranked[:top]:
        lines.append(f"| {p.severity_threshold} | {p.escalation_threshold} | {p.min_category_confidence} | "
                     f"{p.min_severity_confidence} | {len(m.missed_serious)} | {len(m.unknown_not_reviewed)} | "
                     f"{m.ai_runs} | {m.reviews} |")

    lines += ["", "## Every alert (current rule)", "",
              "| Alert | Expected | Jev says | Escalation | Confidence (cat / sev) | Decision |",
              "|---|---|---|---|---|---|"]
    for r in results:
        d = current.decide(r)
        verdict = ("AI + review" if d.needs_review else "AI") if d.run_ai else "skip AI"
        flag = " ⚠ missed" if r["id"] in cur.missed_serious else ""
        conf = " / ".join("–" if r.get(k) is None else f"{r[k]:.2f}"
                          for k in ("category_confidence", "severity_confidence"))
        lines.append(
            f"| {r['id']} | {r['expected_category']}, {SEVERITY_NAMES[r['expected_severity']]} | "
            f"{r['incident_category']}, {SEVERITY_NAMES.get(r['severity_score'], r['severity_score'])} | "
            f"{r['escalation_noul']:.2f} | {conf} | {verdict}{flag} |")
    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------------------
# Question-set gate (docs/tailored-triage-design.md, section 9)
# ---------------------------------------------------------------------------


#: The same wording, run twice, scored up to this many alerts apart (3 Dec:
#: version 1, identical to the built-in, got 39 and 37 of 46; 6 Dec: the
#: built-in run 5 times on 41 alerts never moved without facts and moved by 1
#: with them, see scripts/builtin_repeats.py). A difference this small is not
#: a measurable gain or loss. Kept at the larger figure seen.
NOISE_MARGIN = 2

#: The share of test alerts a question set must put in the right category to pass the gate.
ACCURACY_FLOOR = 0.8


def answer_breakdown(results: list[dict]) -> dict:
    """Wrong categories split into cautious ("unknown": a person looks at
    it) and confident (another category: nobody is told it's in doubt)."""
    wrong = [r for r in results if r["incident_category"] != r["expected_category"]]
    cautious = [r["id"] for r in wrong if r["incident_category"] == "unknown"]
    return {"correct": len(results) - len(wrong), "cautious": cautious,
            "confident_wrong": [r["id"] for r in wrong if r["incident_category"] != "unknown"]}


def _same_wording(a: dict | None, b: dict | None) -> bool:
    def norm(x):
        if isinstance(x, dict):
            return {k: norm(v) for k, v in x.items()}
        if isinstance(x, list):
            return [norm(v) for v in x]
        return " ".join(x.split()) if isinstance(x, str) else x

    return a is not None and b is not None and norm(a) == norm(b)


def gate_notes(candidate: Metrics, baseline: Metrics, cand_results: list[dict], base_results: list[dict],
               candidate_spec: dict | None = None, baseline_spec: dict | None = None) -> list[str]:
    """What a person should know before trusting the gate's verdict. Never
    changes it: the gate's rules stay as they are."""
    notes: list[str] = []
    if _same_wording(candidate_spec, baseline_spec):
        notes.append("The wording is identical to the version in use, so any difference between them is "
                     "Jev's run-to-run variation, not the wording.")
    diff = candidate.category_correct - baseline.category_correct
    if abs(diff) <= NOISE_MARGIN:
        notes.append(f"Category accuracy is {candidate.category_correct} vs {baseline.category_correct} of "
                     f"{candidate.total}: the same wording can score up to {NOISE_MARGIN} alerts apart between "
                     f"runs, so this is no measurable gain or loss.")
    elif diff > 0:
        notes.append(f"Category accuracy is {diff} alerts better ({candidate.category_correct} vs "
                     f"{baseline.category_correct}), more than run-to-run variation ({NOISE_MARGIN}).")
    if candidate.severity_exact < baseline.severity_exact:
        notes.append(f"Severity is exactly right on {candidate.severity_exact} alerts vs "
                     f"{baseline.severity_exact} with the version in use (not part of the gate).")
    if candidate.reviews != baseline.reviews or candidate.ai_runs != baseline.ai_runs:
        notes.append(f"Alerts sent to a person: {candidate.reviews} vs {baseline.reviews}; AI analyses: "
                     f"{candidate.ai_runs} vs {baseline.ai_runs} (not part of the gate).")
    c, b = answer_breakdown(cand_results), answer_breakdown(base_results)
    if c["cautious"] or b["cautious"]:
        notes.append(f"Of the wrong categories, {len(c['cautious'])} (vs {len(b['cautious'])}) were "
                     f"\"unknown\", which a person reviews, and {len(c['confident_wrong'])} (vs "
                     f"{len(b['confident_wrong'])}) were another category.")
    return notes


def category_changes(cand_results: list[dict], base_results: list[dict], margin: int = NOISE_MARGIN) -> dict:
    """The category comparison behind the gate, alert by alert: which alerts
    the candidate got right and the reference wrong ("gained"), and the other
    way round ("lost"). The scores differ by ``len(gained) - len(lost)``.
    ``within_noise``: the gap is no bigger than the same wording's run-to-run
    variation, so a rerun can change the verdict with no change to the wording."""
    base = {r["id"]: r for r in base_results}
    gained, lost = [], []
    for c in cand_results:
        b = base.get(c["id"])
        if b is None:
            continue
        c_ok = c["incident_category"] == c["expected_category"]
        b_ok = b["incident_category"] == b["expected_category"]
        if c_ok and not b_ok:
            gained.append(c["id"])
        elif b_ok and not c_ok:
            lost.append(c["id"])
    cand_correct = sum(1 for c in cand_results if c["incident_category"] == c["expected_category"])
    base_correct = sum(1 for b in base_results if b["incident_category"] == b["expected_category"])
    return {"candidate": cand_correct, "baseline": base_correct, "total": len(cand_results),
            "gained": gained, "lost": lost, "margin": margin,
            "within_noise": abs(cand_correct - base_correct) <= margin}


def serious_downgrades(cand_results: list[dict], base_results: list[dict]) -> list[str]:
    """Alerts labelled High or Critical that the candidate rates below their
    label AND lower than the version in use does: a wording that talks Jev out
    of a serious rating (as the first full drafts did, 2026-11-29)."""
    base = {r["id"]: r["severity_score"] for r in base_results}
    return [r["id"] for r in cand_results
            if r["expected_severity"] >= 2 and r["id"] in base
            and r["severity_score"] < r["expected_severity"] and r["severity_score"] < base[r["id"]]]


def severity_wording_changed(candidate_spec: dict | None, baseline_spec: dict | None) -> bool:
    """Whether the severity question differs. When it doesn't, any severity
    difference is Jev's run-to-run variation and isn't held against the draft."""
    if candidate_spec is None or baseline_spec is None:
        return False
    return not _same_wording({"s": candidate_spec.get("severity")}, {"s": baseline_spec.get("severity")})


def gate_check(candidate: Metrics, baseline: Metrics | None = None, downgrades: list[str] | None = None) -> dict:
    """May the candidate question set be approved? Judged on its own results:

    1. no serious alert would skip the AI analysis
    2. every alert labelled "unknown" still goes to review
    3. it puts at least ``ACCURACY_FLOOR`` of the test alerts in the right category

    ``baseline`` and ``downgrades`` (the comparison with an earlier version of
    the same profile) are accepted for older callers but never change the
    verdict: the comparison is shown as information only (``gate_notes``).
    """
    failures = []
    if candidate.missed_serious:
        failures.append("serious alerts would skip the AI analysis: " + ", ".join(candidate.missed_serious))
    if candidate.unknown_not_reviewed:
        failures.append("'unknown' alerts would not be sent to review: " + ", ".join(candidate.unknown_not_reviewed))
    if candidate.total and candidate.category_correct < accuracy_needed(candidate.total):
        failures.append(f"only {candidate.category_correct} of {candidate.total} alerts were put in the right "
                        f"category; at least {accuracy_needed(candidate.total)} "
                        f"({round(ACCURACY_FLOOR * 100)}%) are needed")
    return {"passed": not failures, "failures": failures}


def accuracy_needed(total: int) -> int:
    """How many of ``total`` test alerts must get the right category."""
    return math.ceil(ACCURACY_FLOOR * total - 1e-9)


def _downgrades_if_severity_changed(candidate, baseline, cand_results, base_results) -> list[str] | None:
    if not severity_wording_changed(getattr(candidate, "spec", None), getattr(baseline, "spec", None)):
        return None
    return serious_downgrades(cand_results, base_results)


#: Tries per sample (on top of the Jev client's own retries), with a pause between.
SAMPLE_ATTEMPTS = 2
SAMPLE_RETRY_PAUSE_S = 5.0
#: This many failed samples in a row means Jev is down: stop instead of waiting on every alert.
MAX_FAILURES_IN_A_ROW = 3


class JevUnavailableError(RuntimeError):
    """Jev failed on too many alerts to calibrate at all."""


def collect_results(samples: list[dict], classify_fn, question_set, facts_fn=None,
                    attempts: int = SAMPLE_ATTEMPTS, pause_s: float | None = None,
                    sleep=None, on_result=None) -> tuple[list[dict], dict[str, str]]:
    """Run ``classify_fn`` (engine.jev_check.classify) with ``question_set``
    on labelled samples, as the live pipeline would (sanitized alert text,
    service facts when ``facts_fn`` is given).

    Returns ``(results, failed)``. A sample Jev can't answer (e.g. it times
    out) is tried again after a pause; if it still fails it is listed in
    ``failed`` (id -> error) and the run goes on. Raises
    ``JevUnavailableError`` if Jev fails on ``MAX_FAILURES_IN_A_ROW`` alerts
    in a row, or on every alert. ``on_result(sample_id)`` is called after
    each sample, answered or not (for progress).
    """
    import time

    from engine.prompt_safety import sanitize_alert

    sleep = sleep or time.sleep
    pause_s = SAMPLE_RETRY_PAUSE_S if pause_s is None else pause_s
    results: list[dict] = []
    failed: dict[str, str] = {}
    in_a_row = 0
    for s in samples:
        if in_a_row >= MAX_FAILURES_IN_A_ROW:
            raise JevUnavailableError(f"Jev failed on {in_a_row} alerts in a row; last error: "
                                      f"{failed[list(failed)[-1]]}")
        facts = facts_fn(s["service_id"]) if facts_fn else None
        if facts and s.get("hold_out_mode"):
            facts = _without_mode(facts, s["hold_out_mode"])
        for attempt in range(1, attempts + 1):
            try:
                jev = classify_fn(sanitize_alert(s["alert"]).text, s["service_id"], facts=facts,
                                  question_set=question_set)
            except Exception as exc:
                logger.warning("calibration sample failed", extra={"sample": s["id"], "attempt": attempt},
                               exc_info=True)
                if attempt < attempts:
                    sleep(pause_s)
                    continue
                failed[s["id"]] = f"{type(exc).__name__}: {exc}"[:300]
                in_a_row += 1
            else:
                # The tier decides whether an uncertain low-risk alert gets the AI (triage_policy).
                tier = s.get("service_tier") or (facts or {}).get("tier")
                results.append({**{k: s[k] for k in ("id", "service_id", "expected_category",
                                                      "expected_severity")}, **jev,
                                **({"service_tier": tier} if tier else {})})
                in_a_row = 0
            break
        if on_result:
            on_result(s["id"])
    if failed and not results:
        raise JevUnavailableError(f"Jev failed on every alert; last error: {failed[list(failed)[-1]]}")
    return results, failed


def _without_mode(facts: dict, mode: str) -> dict | None:
    """``facts`` without the failure mode an alert was made from, so Jev
    can't answer it by matching the alert to its own source text."""
    modes = [m for m in facts.get("known_failure_modes", []) if m.strip().lower() != mode.strip().lower()]
    out = {k: v for k, v in facts.items() if k != "known_failure_modes"}
    if modes:
        out["known_failure_modes"] = modes
    return out or None


def compare_question_sets(samples: list[dict], candidate, baseline, policy: TriagePolicy,
                          classify_fn, facts_fn=None, **collect_kw) -> dict:
    """Run the candidate on the samples and apply the gate, which judges it on
    its own results. With a ``baseline`` (an earlier version of the same
    profile) that runs on the same samples too, and the comparison is reported
    as information that never changes the verdict. Without one there is no
    comparison: ``baseline``, ``category_changes`` and ``gate_notes`` are empty.

    A sample that failed for either version is left out of both, so they are
    still compared on the same alerts, and the gate fails: an incomplete
    calibration can never approve a version.
    """
    cand_results, cand_failed = collect_results(samples, classify_fn, candidate, facts_fn, **collect_kw)
    base_results, base_failed = (collect_results(samples, classify_fn, baseline, facts_fn, **collect_kw)
                                 if baseline is not None else ([], {}))
    failed = {**base_failed, **cand_failed}
    cand_results = [r for r in cand_results if r["id"] not in failed]
    base_results = [r for r in base_results if r["id"] not in failed]
    cand = evaluate(cand_results, policy)
    gate = gate_check(cand)
    if failed:
        gate = {"passed": False, "failures": [
            f"{len(failed)} of {len(samples)} alerts couldn't be classified (is Jev slow or down?): "
            + ", ".join(sorted(failed)) + "; calibrate again"] + gate["failures"]}
    out = {
        "samples": len(samples),
        "failed_samples": failed,
        "policy": {
            "severity_threshold": policy.severity_threshold,
            "escalation_threshold": policy.escalation_threshold,
            "min_category_confidence": policy.min_category_confidence,
            "min_severity_confidence": policy.min_severity_confidence,
        },
        "accuracy_floor": ACCURACY_FLOOR,
        "candidate": {"version": candidate.version, "metrics": cand.as_dict()},
        "baseline": None,
        "gate": gate,
        "gate_notes": [],
        "answers": {"candidate": answer_breakdown(cand_results), "baseline": None},
        "category_changes": None,
        "results": {"candidate": cand_results, "baseline": []},
    }
    if baseline is None:
        return out
    base = evaluate(base_results, policy)
    notes = gate_notes(cand, base, cand_results, base_results,
                       getattr(candidate, "spec", None), getattr(baseline, "spec", None))
    downgrades = _downgrades_if_severity_changed(candidate, baseline, cand_results, base_results)
    if downgrades:
        notes.append(f"Serious alerts rated lower than with version {baseline.version}: " + ", ".join(downgrades)
                     + " (worth a look, not part of the gate).")
    out.update({
        "baseline": {"version": baseline.version, "metrics": base.as_dict()},
        "gate_notes": notes,
        "answers": {"candidate": out["answers"]["candidate"], "baseline": answer_breakdown(base_results)},
        "category_changes": category_changes(cand_results, base_results),
        "results": {"candidate": cand_results, "baseline": base_results},
    })
    return out


def compare_many(samples: list[dict], candidates: dict, baseline, policy: TriagePolicy, classify_fn,
                 facts_fn=None, **collect_kw) -> dict:
    """Like ``compare_question_sets`` for several candidates at once (e.g. a
    draft made with and without the Markdown notes): the baseline runs once,
    every set is scored on the same alerts, and each candidate gets its own
    gate. A sample that failed for any set is left out of all of them."""
    base_results, failed = collect_results(samples, classify_fn, baseline, facts_fn, **collect_kw)
    cand_results = {}
    for name, qs in candidates.items():
        cand_results[name], cand_failed = collect_results(samples, classify_fn, qs, facts_fn, **collect_kw)
        failed = {**failed, **cand_failed}

    def keep(results):
        return [r for r in results if r["id"] not in failed]

    base = evaluate(keep(base_results), policy)
    out = {"samples": len(samples), "failed_samples": failed,
           "baseline": {"version": baseline.version, "metrics": base.as_dict(), "results": keep(base_results)},
           "candidates": {}}
    for name, results in cand_results.items():
        metrics = evaluate(keep(results), policy)
        gate = gate_check(metrics)
        if failed:
            gate = {"passed": False, "failures": [
                f"{len(failed)} of {len(samples)} alerts couldn't be classified: "
                + ", ".join(sorted(failed)) + "; calibrate again"] + gate["failures"]}
        out["candidates"][name] = {"metrics": metrics.as_dict(), "gate": gate, "results": keep(results)}
    return out
