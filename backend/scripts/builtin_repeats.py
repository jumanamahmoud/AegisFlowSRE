"""
backend/scripts/builtin_repeats.py
==================================
How far apart does the SAME wording score when Jev answers it again?

Runs the built-in questions several times on the same profile-matched alerts,
without and with the service facts, and bypasses the score cache (it would
replay one saved answer per alert). The spread between runs is the noise any
"the new wording scored better" claim has to beat (``NOISE_MARGIN`` in
``engine/calibration.py``).

A saved category batch can be passed with --include so its built-in answers
count as one more run (it is rescored with the current labels).

Run from backend/ (one Jev call per alert per arm per run):
    python -m scripts.builtin_repeats samples/profiles/shopfast-20261203.yaml --notes samples/profiles/shopfast-20261203-notes.md --overrides samples/profiles/shopfast-20261203-overrides.json --hold-out-modes --runs 4 --include ../docs/calibration/category-batch-20261206-0900.json
    python -m scripts.builtin_repeats --report ../docs/calibration/builtin-repeats-<time>.json   # no calls
"""

from __future__ import annotations

import argparse
import collections
import itertools
import json
import statistics
import sys
from datetime import datetime, timezone
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()

from engine.calibration import collect_results  # noqa: E402
from engine.profile_alerts import build_alert_set, profile_facts, samples_for_calibration  # noqa: E402
from engine.question_sets import BUILTIN  # noqa: E402
from engine.system_profile import attach_notes, parse_notes, parse_profile  # noqa: E402
from scripts.compare_configs import OUT_DIR, SAMPLES, _save  # noqa: E402

ARMS = ("no_facts", "identity", "facts")
#: What "identity" keeps of the facts: who the service is and how much it
#: matters, without dependencies or failure modes that can lead the category.
IDENTITY_KEYS = ("tier", "purpose")


def identity_only(facts_fn):
    def facts(service_id: str) -> dict | None:
        full = facts_fn(service_id) or {}
        return {k: full[k] for k in IDENTITY_KEYS if k in full} or None
    return facts


def _relabel(results: list[dict], samples: list[dict]) -> list[dict]:
    """Saved answers scored against the current labels (left-out alerts dropped)."""
    labels = {s["id"]: s for s in samples}
    return [{**r, "expected_category": labels[r["id"]]["expected_category"],
             "expected_severity": labels[r["id"]]["expected_severity"]} for r in results if r["id"] in labels]


def spread(report: dict) -> dict:
    """Per arm: correct per run, the widest gap between two runs, and the
    alerts whose answer changed between runs."""
    out = {}
    for arm in ARMS:
        runs = [r["arms"][arm] for r in report["runs"] if arm in r.get("arms", {})]
        if not runs:
            continue
        correct = [sum(x["incident_category"] == x["expected_category"] for x in res) for res in runs]
        answers: dict[str, collections.Counter] = collections.defaultdict(collections.Counter)
        expected = {}
        for res in runs:
            for x in res:
                answers[x["id"]][x["incident_category"]] += 1
                expected[x["id"]] = x["expected_category"]
        # Alert by alert: how many alerts two runs answer differently (what a
        # draft vs built-in comparison would wrongly read as wording effects).
        flips = [sum(a["incident_category"] != b_["incident_category"]
                     for a, b_ in zip(sorted(r1, key=lambda x: x["id"]), sorted(r2, key=lambda x: x["id"])))
                 for r1, r2 in itertools.combinations(runs, 2)]
        out[arm] = {
            "correct": correct,
            "total": len(runs[0]),
            "mean": statistics.mean(correct),
            "sd": statistics.stdev(correct) if len(correct) > 1 else 0.0,
            "widest_gap": max(correct) - min(correct),
            "answers_changed_between_two_runs": {"max": max(flips, default=0),
                                                 "mean": statistics.mean(flips) if flips else 0.0},
            "unstable": {i: {"expected": expected[i], "answers": dict(c)} for i, c in sorted(answers.items())
                         if len(c) > 1},
        }
    return out


def print_spread(s: dict) -> None:
    for arm, a in s.items():
        print(f"[{arm}] built-in, {len(a['correct'])} runs of {a['total']} alerts: correct {a['correct']} "
              f"mean {a['mean']:.1f} sd {a['sd']:.2f}, widest gap {a['widest_gap']}; "
              f"two runs answer {a['answers_changed_between_two_runs']['mean']:.1f} alerts differently on "
              f"average (at most {a['answers_changed_between_two_runs']['max']})")
        for i, u in a["unstable"].items():
            print(f"   {i:28} expected {u['expected']:14} answers {u['answers']}")


def run(args) -> Path:
    from engine.jev_check import JEV_MODEL, classify

    profile, sha = parse_profile(args.profile.read_bytes(), args.profile.name)
    notes, _ = parse_notes(args.notes.read_bytes(), args.notes.name)
    with_notes = attach_notes(profile, notes)
    standard = json.loads(SAMPLES.read_text(encoding="utf-8"))["alerts"]
    overrides = [o for path in args.overrides or [] for o in json.loads(path.read_text(encoding="utf-8"))]
    alert_set = build_alert_set(with_notes, standard, overrides)
    samples = samples_for_calibration(alert_set, hold_out_modes=args.hold_out_modes)
    if args.only:
        samples = [s for s in samples if s["id"].startswith(tuple(args.only))]
        if not samples:
            raise SystemExit(f"no alert id starts with {args.only}")
    full = profile_facts(profile)
    facts_fns = {"no_facts": None, "identity": identity_only(full), "facts": full}

    path = OUT_DIR / f"builtin-repeats-{datetime.now(timezone.utc).strftime('%Y%m%d-%H%M')}.json"
    report = {"profile": str(args.profile), "profile_sha256": sha, "overrides": [str(p) for p in args.overrides or []],
              "arms": args.arms,
              "hold_out_modes": args.hold_out_modes, "jev_model": JEV_MODEL, "samples": len(samples),
              "alert_ids": [s["id"] for s in samples], "runs": []}
    if args.include:
        saved = json.loads(args.include.read_text(encoding="utf-8"))
        report["runs"].append({"run": "saved", "from": str(args.include),
                               "arms": {arm: _relabel(saved["baseline"][arm]["results"], samples)
                                        for arm in args.arms if arm in saved["baseline"]}})
    for n in range(1, args.runs + 1):
        entry = {"run": n, "arms": {}}
        report["runs"].append(entry)
        for arm in args.arms:
            print(f"Run {n}/{args.runs}, {arm}...", flush=True)
            results, failed = collect_results(samples, classify, BUILTIN, facts_fns[arm])
            if failed:
                raise SystemExit(f"Jev failed on {sorted(failed)} ({arm}, run {n}); partial results in {path}")
            entry["arms"][arm] = results
            _save(path, report)
    report["spread"] = spread(report)
    _save(path, report)
    return path


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("profile", type=Path, nargs="?")
    parser.add_argument("--notes", type=Path)
    parser.add_argument("--overrides", type=Path, action="append",
                        help="a JSON list of alert overrides (relabel, exclude or add alerts); repeatable")
    parser.add_argument("--only", nargs="+", metavar="PREFIX",
                        help="score only the alerts whose id starts with one of these (e.g. routine-)")
    parser.add_argument("--arms", nargs="+", choices=ARMS, default=["no_facts", "facts"],
                        help="identity: only the service's tier and purpose, no dependencies or failure modes")
    parser.add_argument("--hold-out-modes", action="store_true")
    parser.add_argument("--runs", type=int, default=4)
    parser.add_argument("--include", type=Path, help="a saved category batch whose built-in answers count as a run")
    parser.add_argument("--report", type=Path, help="only print the spread of a saved file (no calls)")
    args = parser.parse_args()
    if args.report:
        path = args.report
    else:
        if not args.profile or not args.notes:
            parser.error("give PROFILE and --notes (or --report FILE)")
        path = run(args)
    print_spread(spread(json.loads(path.read_text(encoding="utf-8"))))
    print(f"\nFile: {path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
