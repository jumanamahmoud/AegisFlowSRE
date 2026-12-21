"""
backend/scripts/severity_batch.py
=================================
Do severity examples from the profile help Jev rate severity? (2026-12-08)

Three arms, each scored on the same labelled alerts in every run, with the
service facts Jev gets in the live pipeline:

* ``builtin``        the built-in questions (the reference)
* ``builtin_now``    the built-in questions plus the fixed "rate the impact as
                     it is now" sentence (engine.question_drafter.NOW_NOT_LATER),
                     to see what that sentence does on its own
* ``examples``       a fresh severity-examples draft per run (scope "severity":
                     the built-in levels word for word, this system's examples
                     after each, plus the same sentence)

Jev is called every time (no score cache): the spread between runs is part of
what is measured. Everything is saved after each arm (--resume continues).

What counts, per run: severity exactly right and within one level, ratings
above and below the label, serious alerts (labelled High or Critical) that
skip the AI, and serious alerts rated lower than the same run's built-in
(``engine.calibration.serious_downgrades``, the gate's new rule). The
category should not move: the category question isn't changed.

Run from backend/ (per run: 1 draft, 3 x N Jev calls):
    python -m scripts.severity_batch samples/profiles/shopfast-20261203.yaml --notes samples/profiles/shopfast-20261203-notes.md --overrides samples/profiles/shopfast-20261203-overrides.json --overrides samples/profiles/shopfast-20261203-extra-alerts.json --overrides samples/profiles/shopfast-20261203-routine-alerts.json --hold-out-modes --runs 3
    python -m scripts.severity_batch --report ../docs/calibration/severity-batch-<time>.json   # no calls
"""

from __future__ import annotations

import argparse
import collections
import json
import statistics
import sys
from datetime import datetime, timezone
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()

from engine.calibration import NOISE_MARGIN, collect_results, evaluate, gate_check, serious_downgrades  # noqa: E402
from engine.profile_alerts import build_alert_set, profile_facts, samples_for_calibration  # noqa: E402
from engine.question_drafter import with_now_not_later  # noqa: E402
from engine.question_sets import BUILTIN, LEVEL_NAMES, QuestionSet, QuestionSetValidationError, validate_spec  # noqa: E402
from engine.system_profile import attach_notes, parse_notes, parse_profile  # noqa: E402
from engine.triage_policy import TriagePolicy  # noqa: E402
from scripts.compare_configs import OUT_DIR, SAMPLES, _draft, _save  # noqa: E402

ARMS = ("builtin", "builtin_now", "examples")


def severity_counts(results: list[dict]) -> dict:
    """How the severity answers compare with the labels."""
    diffs = [r["severity_score"] - r["expected_severity"] for r in results]
    return {
        "exact": sum(d == 0 for d in diffs),
        "within_one": sum(abs(d) <= 1 for d in diffs),
        "too_high": sum(d > 0 for d in diffs),
        "too_low": sum(d < 0 for d in diffs),
        "serious_too_low": sum(d < 0 and r["expected_severity"] >= 2 for d, r in zip(diffs, results)),
    }


def score_run(entry: dict, policy: TriagePolicy) -> dict:
    """One run: every arm's counts, with downgrades and the gate against that run's built-in."""
    base = entry["arms"].get("builtin")
    out = {}
    for arm in ARMS:
        res = entry["arms"].get(arm)
        if res is None:
            continue
        m = evaluate(res, policy)
        downgrades = serious_downgrades(res, base) if base is not None and arm != "builtin" else []
        gate = gate_check(m) if base is not None and arm != "builtin" else None
        if gate is not None and downgrades:  # this study also holds a severity wording to "no downgrades"
            gate = {"passed": False, "failures": ["serious alerts rated lower than the built-in: "
                                                  + ", ".join(downgrades)] + gate["failures"]}
        out[arm] = {**severity_counts(res), "total": m.total, "category_correct": m.category_correct,
                    "missed_serious": m.missed_serious, "downgrades": downgrades, "ai_runs": m.ai_runs,
                    "reviews": m.reviews, "gate": gate}
    return out


def per_alert(report: dict) -> dict:
    """Alert by alert: how many runs each arm got the severity exactly right."""
    out: dict[str, dict] = collections.defaultdict(lambda: {"expected": None, **{a: [] for a in ARMS}})
    for entry in report["runs"]:
        for arm, res in entry["arms"].items():
            for r in res:
                out[r["id"]]["expected"] = r["expected_severity"]
                out[r["id"]][arm].append(r["severity_score"])
    return dict(out)


def summarize(report: dict, policy: TriagePolicy) -> dict:
    runs = [score_run(e, policy) for e in report["runs"]]
    summary: dict = {"runs": runs, "arms": {}}
    for arm in ARMS:
        rows = [r[arm] for r in runs if arm in r]
        if not rows:
            continue

        def stat(key, rows=rows):
            vals = [len(x[key]) if isinstance(x[key], list) else x[key] for x in rows]
            return {"values": vals, "mean": statistics.mean(vals)}

        summary["arms"][arm] = {k: stat(k) for k in ("exact", "within_one", "too_high", "too_low", "serious_too_low",
                                                    "category_correct", "missed_serious", "downgrades", "ai_runs",
                                                    "reviews")}
        summary["arms"][arm]["gate_passes"] = sum(bool(x["gate"] and x["gate"]["passed"]) for x in rows)
        summary["arms"][arm]["total"] = rows[0]["total"]
    alerts = per_alert(report)
    changed = {}
    for aid, a in alerts.items():
        exact = {arm: sum(s == a["expected"] for s in a[arm]) for arm in ARMS if a[arm]}
        if len(set(exact.values())) > 1:
            changed[aid] = {"expected": LEVEL_NAMES[a["expected"]],
                            **{arm: [LEVEL_NAMES[s] for s in a[arm]] for arm in ARMS if a[arm]}}
    summary["alerts_that_differ"] = dict(sorted(changed.items()))
    return summary


def print_summary(s: dict) -> None:
    for arm, a in s["arms"].items():
        line = (f"[{arm:11}] exact {a['exact']['values']} (mean {a['exact']['mean']:.1f}/{a['total']}), "
                f"within one {a['within_one']['mean']:.1f}, too high {a['too_high']['mean']:.1f}, too low "
                f"{a['too_low']['mean']:.1f} (serious {a['serious_too_low']['mean']:.1f}); category "
                f"{a['category_correct']['values']}; missed serious {a['missed_serious']['values']}; "
                f"AI {a['ai_runs']['mean']:.1f}, reviews {a['reviews']['mean']:.1f}")
        if arm != "builtin":
            line += f"; downgrades {a['downgrades']['values']}; gate {a['gate_passes']}/{len(a['exact']['values'])}"
        print(line)
    print(f"\n(Run-to-run noise for the same wording is about {NOISE_MARGIN} alerts.)")
    print(f"\nAlerts whose severity differs between arms ({len(s['alerts_that_differ'])}):")
    for aid, a in s["alerts_that_differ"].items():
        print(f"  {aid:28} label {a['expected']:9} " + "  ".join(f"{arm}: {'/'.join(v)}" for arm, v in a.items()
                                                               if arm != "expected"))


def run(args) -> Path:
    from engine.jev_check import JEV_MODEL, classify

    if args.resume:
        path, report = args.resume, json.loads(args.resume.read_text(encoding="utf-8"))
    else:
        path = OUT_DIR / f"severity-batch-{datetime.now(timezone.utc).strftime('%Y%m%d-%H%M')}.json"
        report = None
    profile, sha = parse_profile(args.profile.read_bytes(), args.profile.name)
    notes, notes_sha = parse_notes(args.notes.read_bytes(), args.notes.name)
    with_notes = attach_notes(profile, notes)
    standard = json.loads(SAMPLES.read_text(encoding="utf-8"))["alerts"]
    overrides = [o for p in args.overrides or [] for o in json.loads(p.read_text(encoding="utf-8"))]
    samples = samples_for_calibration(build_alert_set(with_notes, standard, overrides),
                                      hold_out_modes=args.hold_out_modes)
    facts = profile_facts(profile)
    if report is None:
        report = {"profile": str(args.profile), "profile_sha256": sha, "notes": str(args.notes),
                  "notes_sha256": notes_sha, "overrides": [str(p) for p in args.overrides or []],
                  "hold_out_modes": args.hold_out_modes, "jev_model": JEV_MODEL, "samples": len(samples),
                  "alert_ids": [s["id"] for s in samples], "facts": "live (tier, purpose, dependencies, modes)",
                  "builtin_now": with_now_not_later(BUILTIN.spec), "runs": []}
    print(f"{len(samples)} alerts, {args.runs} runs, arms {', '.join(ARMS)}", flush=True)

    done = {e["run"]: e for e in report["runs"]}
    for n in range(1, args.runs + 1):
        entry = done.get(n)
        if entry is None:
            entry = {"run": n, "arms": {}}
            report["runs"].append(entry)
        if "draft" not in entry:
            print(f"Run {n}: drafting severity examples...", flush=True)
            draft = _draft(with_notes, "severity")
            if draft is None:
                raise SystemExit("no valid draft; try again later")
            try:
                validate_spec(draft.spec, known_service_ids=with_notes.known_ids())
                problems = []
            except QuestionSetValidationError as exc:
                problems = exc.errors
            entry["draft"] = {"model": draft.model, "attempts": draft.attempts, "rationale": draft.rationale,
                              "severity": draft.spec["severity"], "problems": problems, "spec": draft.spec}
            _save(path, report)
        sets = {"builtin": BUILTIN, "builtin_now": QuestionSet(-1, report["builtin_now"]),
                "examples": QuestionSet(100 + n, entry["draft"]["spec"])}
        for arm in ARMS:
            if arm in entry["arms"]:
                continue
            print(f"Run {n}: {arm}...", flush=True)
            results, failed = collect_results(samples, classify, sets[arm], facts)
            if failed:
                raise SystemExit(f"Jev failed on {sorted(failed)} ({arm}, run {n}); resume with --resume {path}")
            entry["arms"][arm] = results
            _save(path, report)
    report["summary"] = summarize(report, TriagePolicy.from_env())
    _save(path, report)
    return path


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("profile", type=Path, nargs="?")
    parser.add_argument("--notes", type=Path)
    parser.add_argument("--overrides", type=Path, action="append",
                        help="a JSON list of alert overrides (relabel, exclude or add alerts); repeatable")
    parser.add_argument("--hold-out-modes", action="store_true")
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--resume", type=Path, help="continue an interrupted severity-batch-<time>.json")
    parser.add_argument("--report", type=Path, help="only print the scores of a saved file (no calls)")
    args = parser.parse_args()
    if args.report:
        path = args.report
    else:
        if not args.profile or not args.notes:
            parser.error("give PROFILE and --notes (or --report FILE)")
        path = run(args)
    report = json.loads(path.read_text(encoding="utf-8"))
    print_summary(summarize(report, TriagePolicy.from_env()))
    print(f"\nFile: {path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
