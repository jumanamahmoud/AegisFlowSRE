"""
backend/scripts/compare_configs.py
===================================
Head-to-head test of two ways to tailor the Jev questions, n runs each, on
the same labelled alerts (docs/tailored-triage.md, "A vs B"):

* **A, full draft with notes:** the AI rewords all three questions, from the
  YAML profile plus the Markdown notes.
* **B, category only:** the AI rewords only the category question, from the
  same profile and notes; severity and escalation stay exactly as built in.

Both get the same input, so the drafting scope is the only difference. Each
run makes a new draft for A and for B (alternating which goes first) and
scores it with Jev on every alert. The built-in questions are scored once.
Jev answers are cached by (wording version, alert id) in
docs/calibration/score-cache/, so a re-run or --resume only pays for wording
it hasn't seen.

The drafting model is pinned (--draft-model) so a rate limit can't silently
switch half the drafts to a smaller model; the script waits and retries.

Results are scored under the decision threshold (--escalation-threshold,
from scripts/escalation_threshold.py) and the current one from .env, and
the pre-agreed decision rules are applied:

1. Safety first: a configuration with 2+ missed serious alerts in any run is
   disqualified.
2. Compare mean missed serious alerts, then mean reviews.
3. If A and B are within noise (difference no more than 2 standard errors on
   both), prefer B, the simpler and more constrained design.
4. If neither reliably beats the built-in questions (not disqualified, gate
   passed in at least 80% of runs, mean category accuracy no worse), say so.

Run from backend/ (about 22 Jev calls and 1 draft per configuration per run):
    python -m scripts.compare_configs samples/profiles/shopfast.yaml --notes samples/profiles/shopfast-notes.md --runs 10
    python -m scripts.compare_configs ... --resume ../docs/calibration/ab-<time>.json
    python -m scripts.compare_configs --report ../docs/calibration/ab-<time>.json    # re-score, no calls
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()

from engine.calibration import collect_results, evaluate, gate_check  # noqa: E402
from engine.question_drafter import DraftError, draft_question_set  # noqa: E402
from engine.question_sets import BUILTIN, QuestionSet  # noqa: E402
from engine.score_cache import ScoreCache, cached_classifier, wording_hash  # noqa: E402
from engine.system_profile import ProfileError, attach_notes, parse_notes, parse_profile  # noqa: E402
from engine.triage_policy import TriagePolicy  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
SAMPLES = ROOT / "samples" / "calibration" / "alerts.json"
OUT_DIR = ROOT.parent / "docs" / "calibration"
DEFAULT_CACHE = OUT_DIR / "score-cache" / "jev-scores.jsonl"

CONFIGS = {
    "A": {"name": "A: full draft with notes", "scope": "full"},
    "B": {"name": "B: category only (with notes)", "scope": "category"},
}
DISQUALIFY_AT = 2        # rule 1: this many missed serious alerts in any run disqualifies
RELIABLE_GATE_RATE = 0.8  # rule 4


# ---------------------------------------------------------------------------
# Scoring (pure: no AI or Jev calls)
# ---------------------------------------------------------------------------


def _stats(values: list[float]) -> dict:
    n = len(values)
    if not n:
        return {"n": 0, "mean": None, "min": None, "max": None, "sd": None}
    mean = sum(values) / n
    sd = math.sqrt(sum((v - mean) ** 2 for v in values) / (n - 1)) if n > 1 else 0.0
    return {"n": n, "mean": mean, "min": min(values), "max": max(values), "sd": sd}


def score(report: dict, policy: TriagePolicy) -> dict:
    """Per-run and summary metrics for every configuration under ``policy``."""
    base_results = report["baseline"]["results"]
    out = {"policy": policy.__dict__, "configs": {}}
    base_m = evaluate(base_results, policy)
    out["baseline"] = {**base_m.as_dict(), "review_rate": base_m.reviews / base_m.total}
    for key in CONFIGS:
        runs = []
        for r in report["runs"]:
            res = r.get("configs", {}).get(key)
            if not res or not res.get("results"):
                continue
            failed = set(res.get("failed_samples") or {})
            cand = [x for x in res["results"] if x["id"] not in failed]
            base = evaluate([x for x in base_results if x["id"] not in failed], policy)
            m = evaluate(cand, policy)
            gate = gate_check(m, base)
            runs.append({
                "run": r["run"], "category_correct": m.category_correct, "total": m.total,
                "severity_exact": m.severity_exact, "missed_serious": m.missed_serious,
                "unknown_not_reviewed": m.unknown_not_reviewed, "reviews": m.reviews,
                "review_rate": m.reviews / m.total if m.total else None,
                "gate": gate["passed"] and not failed, "failed_samples": sorted(failed),
            })
        out["configs"][key] = {
            "runs": runs,
            "category_correct": _stats([x["category_correct"] for x in runs]),
            "severity_exact": _stats([x["severity_exact"] for x in runs]),
            "missed_serious": _stats([len(x["missed_serious"]) for x in runs]),
            "unknown_not_reviewed": _stats([len(x["unknown_not_reviewed"]) for x in runs]),
            "reviews": _stats([x["reviews"] for x in runs]),
            "review_rate": _stats([x["review_rate"] for x in runs]),
            "gate_passes": sum(x["gate"] for x in runs),
        }
    out["decision"] = decide(out)
    return out


def _within_noise(a: dict, b: dict) -> bool:
    if not a["n"] or not b["n"]:
        return False
    se = math.sqrt((a["sd"] ** 2) / a["n"] + (b["sd"] ** 2) / b["n"])
    return abs(a["mean"] - b["mean"]) <= 2 * se


def decide(scored: dict) -> dict:
    """Apply the pre-agreed decision rules (see the module docstring)."""
    base = scored["baseline"]
    notes, status = [], {}
    for key, c in scored["configs"].items():
        runs = len(c["runs"])
        if not runs:
            status[key] = "no runs"
            continue
        worst = c["missed_serious"]["max"]
        if worst >= DISQUALIFY_AT:
            status[key] = "disqualified"
            notes.append(f"{key}: disqualified by rule 1 (worst run missed {worst} serious alerts).")
            continue
        reliable = (c["gate_passes"] / runs >= RELIABLE_GATE_RATE
                    and c["category_correct"]["mean"] >= base["category_correct"])
        status[key] = "qualified, beats built-in" if reliable else "qualified, does not reliably beat built-in"

    qualified = [k for k, s in status.items() if s.startswith("qualified")]
    winner = None
    if len(qualified) == 2:
        a, b = scored["configs"]["A"], scored["configs"]["B"]
        noise = _within_noise(a["missed_serious"], b["missed_serious"]) and _within_noise(a["reviews"], b["reviews"])
        if noise:
            winner = "B"
            notes.append("Rule 3: A and B are within noise on missed serious alerts and reviews, so B "
                         "(category only, simpler) is preferred.")
        else:
            ka = (a["missed_serious"]["mean"], a["reviews"]["mean"])
            kb = (b["missed_serious"]["mean"], b["reviews"]["mean"])
            winner = "A" if ka < kb else "B"
            notes.append(f"Rule 2: {winner} is better on mean missed serious alerts, then reviews "
                         f"(A {ka[0]:.2f} / {ka[1]:.1f}, B {kb[0]:.2f} / {kb[1]:.1f}), beyond noise.")
    elif len(qualified) == 1:
        winner = qualified[0]
        notes.append(f"Only {winner} survives rule 1.")
    else:
        notes.append("Neither configuration survives rule 1.")

    if winner and not status[winner].endswith("beats built-in"):
        notes.append(f"Rule 4: {winner} is the better of the two but does not reliably beat the built-in "
                     f"questions (gate passed in under {RELIABLE_GATE_RATE:.0%} of runs, or lower category "
                     f"accuracy), so keep the built-in questions for now.")
        recommendation = "keep built-in"
    elif winner:
        recommendation = winner
    else:
        notes.append("Rule 4: neither configuration reliably beats the built-in questions.")
        recommendation = "keep built-in"
    return {"status": status, "preferred": winner, "recommendation": recommendation, "notes": notes}


def markdown(report: dict, scorings: dict[str, dict]) -> str:
    lines = [f"# A vs B: {report['runs_requested']} runs each on {report['samples']} alerts", "",
             f"Profile `{report['profile']}`, notes `{report['notes']}`, drafting model "
             f"`{report['draft_model']}`, Jev `{report['jev_model']}`. Started {report['started_at']}.", "",
             "- **A:** full draft with notes. **B:** category only, with the same notes; severity and "
             "escalation kept as built in.",
             "- The built-in questions were scored once and reused for every run (from the score cache).", ""]
    for label, sc in scorings.items():
        p = sc["policy"]
        b = sc["baseline"]
        lines += [f"## {label}: escalation ≥ {p['escalation_threshold']}, severity ≥ {p['severity_threshold']}, "
                  f"min confidence {p['min_category_confidence']} / {p['min_severity_confidence']}", "",
                  "| | Runs | Category right, mean (min–max) | Missed serious, mean (min–max) | "
                  "\"Unknown\" not reviewed, mean | Reviews, mean (rate) | Gate passed |",
                  "|---|---|---|---|---|---|---|",
                  f"| Built-in | 1 | {b['category_correct']}/{b['total']} | {len(b['missed_serious'])} "
                  f"({', '.join(b['missed_serious']) or 'none'}) | {len(b['unknown_not_reviewed'])} | "
                  f"{b['reviews']} ({b['review_rate']:.0%}) | — |"]
        for key, c in sc["configs"].items():
            if not c["runs"]:
                lines.append(f"| {CONFIGS[key]['name']} | 0 | — | — | — | — | — |")
                continue
            cc, ms, rv = c["category_correct"], c["missed_serious"], c["reviews"]
            total = c["runs"][0]["total"]
            lines.append(
                f"| {CONFIGS[key]['name']} | {len(c['runs'])} | {cc['mean']:.1f}/{total} ({cc['min']}–{cc['max']}) | "
                f"{ms['mean']:.2f} ({ms['min']}–{ms['max']}) | {c['unknown_not_reviewed']['mean']:.2f} | "
                f"{rv['mean']:.1f} ({c['review_rate']['mean']:.0%}) | {c['gate_passes']}/{len(c['runs'])} |")
        d = sc["decision"]
        lines += ["", "**Decision rules:** " + " ".join(d["notes"]),
                  "", f"**Recommendation under this threshold: {d['recommendation']}.**", "",
                  "| Run | " + " | ".join(f"{k}: category / missed serious / reviews / gate" for k in sc["configs"]) +
                  " |", "|---|" + "---|" * len(sc["configs"])]
        by_run: dict[int, dict] = {}
        for key, c in sc["configs"].items():
            for r in c["runs"]:
                by_run.setdefault(r["run"], {})[key] = r
        for run in sorted(by_run):
            cells = []
            for key in sc["configs"]:
                r = by_run[run].get(key)
                cells.append("—" if r is None else
                             f"{r['category_correct']}/{r['total']} / {', '.join(r['missed_serious']) or '0'} / "
                             f"{r['reviews']} / {'pass' if r['gate'] else 'fail'}")
            lines.append(f"| {run} | " + " | ".join(cells) + " |")
        lines.append("")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Running (AI + Jev)
# ---------------------------------------------------------------------------


def _draft(profile, scope: str, max_format_failures: int = 3, max_waits: int = 15):
    """A valid draft, waiting out rate limits and retrying format failures."""
    waits = failures = 0
    while True:
        try:
            return draft_question_set(profile, BUILTIN, scope=scope)
        except DraftError as exc:
            if exc.errors:  # the model's answer kept breaking the rules
                failures += 1
                print(f"    draft rejected ({failures}/{max_format_failures}): {exc.errors[:2]}")
                if failures >= max_format_failures:
                    return None
            else:  # the model is unavailable (rate limit): wait and try again
                waits += 1
                if waits > max_waits:
                    print("    drafting model still unavailable; giving up on this draft")
                    return None
                print(f"    drafting model unavailable, waiting 60 s ({waits}/{max_waits})")
                time.sleep(60)


def run_experiment(args) -> Path:
    from engine.jev_check import JEV_MODEL, classify

    profile, sha = parse_profile(args.profile.read_bytes(), args.profile.name)
    notes, notes_sha = parse_notes(args.notes.read_bytes(), args.notes.name)
    with_notes = attach_notes(profile, notes)
    samples = json.loads(SAMPLES.read_text(encoding="utf-8"))["alerts"]
    samples += [{"id": f"profile-{i:02}", **s.model_dump()} for i, s in enumerate(profile.sample_alerts, 1)]

    cache = ScoreCache(args.cache)
    jev = cached_classifier(classify, cache, samples, JEV_MODEL)
    print(f"Score cache: {args.cache} ({len(cache)} entries)")

    if args.resume:
        path = args.resume
        report = json.loads(path.read_text(encoding="utf-8"))
        report["runs_requested"] = max(report["runs_requested"], args.runs)
    else:
        path = OUT_DIR / f"ab-{datetime.now(timezone.utc).strftime('%Y%m%d-%H%M')}.json"
        report = {"profile": str(args.profile), "profile_sha256": sha, "notes": str(args.notes),
                  "notes_sha256": notes_sha, "draft_model": args.draft_model, "jev_model": JEV_MODEL,
                  "samples": len(samples), "runs_requested": args.runs,
                  "started_at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "runs": []}

    if "baseline" not in report:
        print("Scoring the built-in questions...")
        results, failed = collect_results(samples, jev, BUILTIN)
        if failed:
            print(f"Jev failed on {sorted(failed)} for the built-in questions; run again later.")
            return path
        report["baseline"] = {"wording": wording_hash(BUILTIN.spec), "results": results}
        _save(path, report)

    done = {r["run"]: r for r in report["runs"]}
    for run in range(1, report["runs_requested"] + 1):
        entry = done.get(run) or {"run": run, "configs": {}}
        if run not in done:
            report["runs"].append(entry)
        order = ["A", "B"] if run % 2 else ["B", "A"]
        for key in order:
            if entry["configs"].get(key, {}).get("results"):
                continue
            print(f"\nRun {run}/{report['runs_requested']}, {CONFIGS[key]['name']}: drafting...")
            draft = _draft(with_notes, CONFIGS[key]["scope"])
            if draft is None:
                entry["configs"][key] = {"error": "no valid draft"}
                _save(path, report)
                continue
            qs = QuestionSet(run * 10 + (1 if key == "A" else 2), draft.spec)
            hits_before = cache.hits
            results, failed = collect_results(samples, jev, qs)
            m = evaluate(results, args.policy)
            print(f"  {draft.model}, {draft.attempts} attempt(s); category {m.category_correct}/{m.total}, "
                  f"missed serious {m.missed_serious or 0}, reviews {m.reviews}"
                  f"{'; cached ' + str(cache.hits - hits_before) if cache.hits > hits_before else ''}"
                  f"{'; Jev failed on ' + str(sorted(failed)) if failed else ''}")
            entry["configs"][key] = {"scope": draft.scope, "model": draft.model, "attempts": draft.attempts,
                                     "rationale": draft.rationale, "wording": wording_hash(draft.spec),
                                     "questions": draft.spec, "results": results, "failed_samples": failed}
            _save(path, report)  # after every draft, so --resume loses nothing
    report["finished_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    report["cache"] = {"hits": cache.hits, "misses": cache.misses, "entries": len(cache)}
    _save(path, report)
    print(f"\nScore cache: {cache.hits} hits, {cache.misses} misses, {len(cache)} entries.")
    return path


def _save(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")


def write_report(path: Path, decision_threshold: float) -> str:
    report = json.loads(path.read_text(encoding="utf-8"))
    current = TriagePolicy.from_env()
    scorings = {"Decision threshold": score(report, replace(current, escalation_threshold=decision_threshold))}
    if abs(current.escalation_threshold - decision_threshold) > 1e-9:
        scorings["Current threshold (.env)"] = score(report, current)
    text = markdown(report, scorings)
    report["scoring"] = scorings
    _save(path, report)
    path.with_suffix(".md").write_text(text, encoding="utf-8")
    return text


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("profile", type=Path, nargs="?", help="the system profile (YAML or JSON)")
    parser.add_argument("--notes", type=Path, help="the Markdown notes file (used by both A and B)")
    parser.add_argument("--runs", type=int, default=10, help="runs per configuration (default 10)")
    parser.add_argument("--escalation-threshold", type=float, default=0.24,
                        help="decision threshold (default 0.24, from scripts/escalation_threshold.py)")
    parser.add_argument("--draft-model", default="openai/gpt-oss-120b", help="pin the drafting model")
    parser.add_argument("--cache", type=Path, default=DEFAULT_CACHE, help="Jev score cache (JSON Lines)")
    parser.add_argument("--resume", type=Path, help="continue an interrupted ab-<time>.json")
    parser.add_argument("--report", type=Path, help="only re-score a saved ab-<time>.json (no calls)")
    args = parser.parse_args()

    if not args.report:
        if not args.profile or not args.notes:
            parser.error("give PROFILE and --notes (or --report FILE)")
        try:
            parse_profile(args.profile.read_bytes(), args.profile.name)
            parse_notes(args.notes.read_bytes(), args.notes.name)
        except ProfileError as exc:
            print("Invalid input:", *exc.errors, sep="\n  - ")
            return 1
        os.environ["GROQ_MODELS"] = args.draft_model  # read when the Groq client is first created
        args.policy = replace(TriagePolicy.from_env(), escalation_threshold=args.escalation_threshold)
        path = run_experiment(args)
    else:
        path = args.report
    print("\n" + write_report(path, args.escalation_threshold))
    print(f"Saved: {path} and {path.with_suffix('.md')}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
