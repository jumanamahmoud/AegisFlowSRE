"""
backend/scripts/facts_batch.py
==============================
Which service facts should Jev get? (2026-12-08)

Scores one wording (by default the active version, read from Supabase; only
read, never changed) on the same labelled alerts with each fact mode
(engine.service_facts.JEV_FACT_MODES), several runs each:

* ``full``      tier, purpose, dependencies and known failure modes (live until now)
* ``identity``  tier and purpose only
* ``none``      no facts (optional, --modes)

Jev is called every time (no score cache). What counts per run: category
correct, severity exactly right, ratings too high / too low (and serious ones
too low), serious alerts that skip the AI, AI runs and reviews.

Run from backend/ (modes x runs x N Jev calls):
    python -m scripts.facts_batch samples/profiles/shopfast-20261203.yaml --notes samples/profiles/shopfast-20261203-notes.md --overrides samples/profiles/shopfast-20261203-overrides.json --overrides samples/profiles/shopfast-20261203-extra-alerts.json --overrides samples/profiles/shopfast-20261203-routine-alerts.json --hold-out-modes --runs 3
    python -m scripts.facts_batch --report ../docs/calibration/facts-batch-<time>.json   # no calls
"""

from __future__ import annotations

import argparse
import collections
import functools
import json
import statistics
import sys
from datetime import datetime, timezone
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()

from engine.calibration import NOISE_MARGIN, collect_results, evaluate  # noqa: E402
from engine.profile_alerts import build_alert_set, profile_facts, samples_for_calibration  # noqa: E402
from engine.question_sets import BUILTIN, LEVEL_NAMES, QuestionSet  # noqa: E402
from engine.service_facts import JEV_FACT_MODES  # noqa: E402
from engine.system_profile import attach_notes, parse_notes, parse_profile  # noqa: E402
from engine.triage_policy import TriagePolicy  # noqa: E402
from scripts.compare_configs import OUT_DIR, SAMPLES, _save  # noqa: E402
from scripts.severity_batch import severity_counts  # noqa: E402


def summarize(report: dict, policy: TriagePolicy) -> dict:
    modes = report["modes"]
    out: dict = {"modes": {}, "alerts_that_differ": {}}
    for mode in modes:
        rows = []
        for entry in report["runs"]:
            res = entry["modes"].get(mode)
            if res is None:
                continue
            m = evaluate(res, policy)
            rows.append({**severity_counts(res), "category_correct": m.category_correct,
                         "missed_serious": len(m.missed_serious), "ai_runs": m.ai_runs, "reviews": m.reviews,
                         "total": m.total})
        if rows:
            out["modes"][mode] = {k: {"values": [r[k] for r in rows], "mean": statistics.mean(r[k] for r in rows)}
                                  for k in rows[0] if k != "total"}
            out["modes"][mode]["total"] = rows[0]["total"]
    # Alert by alert: answers per mode across runs, where the modes disagree on how often they're right.
    answers: dict = collections.defaultdict(lambda: collections.defaultdict(list))
    labels: dict = {}
    for entry in report["runs"]:
        for mode, res in entry["modes"].items():
            for r in res:
                labels[r["id"]] = (r["expected_category"], r["expected_severity"])
                answers[r["id"]][mode].append((r["incident_category"], r["severity_score"]))
    for aid, by_mode in sorted(answers.items()):
        cat, sev = labels[aid]
        right = {m: (sum(c == cat for c, _ in v), sum(s == sev for _, s in v)) for m, v in by_mode.items()}
        if len(set(right.values())) > 1:
            out["alerts_that_differ"][aid] = {
                "label": f"{cat}/{LEVEL_NAMES[sev]}",
                **{m: " ".join(f"{c}/{LEVEL_NAMES[s]}" for c, s in v) for m, v in by_mode.items()}}
    return out


def print_summary(s: dict) -> None:
    for mode, a in s["modes"].items():
        print(f"[{mode:8}] category {a['category_correct']['values']} (mean {a['category_correct']['mean']:.1f}/"
              f"{a['total']}); severity exact {a['exact']['values']} (mean {a['exact']['mean']:.1f}), too high "
              f"{a['too_high']['mean']:.1f}, too low {a['too_low']['mean']:.1f} (serious "
              f"{a['serious_too_low']['mean']:.1f}); missed serious {a['missed_serious']['values']}; "
              f"AI {a['ai_runs']['mean']:.1f}, reviews {a['reviews']['mean']:.1f}")
    print(f"\n(Run-to-run noise for the same setup is about {NOISE_MARGIN} alerts.)")
    print(f"\nAlerts where the modes differ ({len(s['alerts_that_differ'])}):")
    for aid, a in s["alerts_that_differ"].items():
        print(f"  {aid:28} label {a['label']}")
        for mode, v in a.items():
            if mode != "label":
                print(f"      {mode:8} {v}")


def _wording(version: int | None) -> QuestionSet:
    if version == 0:
        return BUILTIN
    from database.question_set_store import QuestionSetStore
    from database.supabase_client import get_supabase

    store = QuestionSetStore(get_supabase())
    if version is None:
        return store.active_question_set()
    row = store.require_set(version)
    return QuestionSet(row["version"], row["questions"])


def run(args) -> Path:
    from engine.jev_check import JEV_MODEL, classify

    if args.resume:
        path, report = args.resume, json.loads(args.resume.read_text(encoding="utf-8"))
    else:
        path, report = OUT_DIR / f"facts-batch-{datetime.now(timezone.utc).strftime('%Y%m%d-%H%M')}.json", None
    profile, sha = parse_profile(args.profile.read_bytes(), args.profile.name)
    notes, _ = parse_notes(args.notes.read_bytes(), args.notes.name)
    with_notes = attach_notes(profile, notes)
    standard = json.loads(SAMPLES.read_text(encoding="utf-8"))["alerts"]
    overrides = [o for p in args.overrides or [] for o in json.loads(p.read_text(encoding="utf-8"))]
    samples = samples_for_calibration(build_alert_set(with_notes, standard, overrides),
                                      hold_out_modes=args.hold_out_modes)
    facts = profile_facts(profile)
    if report is None:
        qs = _wording(args.version)
        report = {"profile": str(args.profile), "profile_sha256": sha,
                  "overrides": [str(p) for p in args.overrides or []], "hold_out_modes": args.hold_out_modes,
                  "jev_model": JEV_MODEL, "samples": len(samples), "alert_ids": [s["id"] for s in samples],
                  "version": qs.version, "questions": qs.spec, "modes": args.modes, "runs": []}
    qs = QuestionSet(report["version"], report["questions"])
    print(f"{len(samples)} alerts, wording version {qs.version}, modes {', '.join(report['modes'])}, "
          f"{args.runs} runs", flush=True)
    done = {e["run"]: e for e in report["runs"]}
    for n in range(1, args.runs + 1):
        entry = done.get(n)
        if entry is None:
            entry = {"run": n, "modes": {}}
            report["runs"].append(entry)
        for mode in report["modes"]:
            if mode in entry["modes"]:
                continue
            print(f"Run {n}: {mode}...", flush=True)
            results, failed = collect_results(samples, functools.partial(classify, fact_mode=mode), qs, facts)
            if failed:
                raise SystemExit(f"Jev failed on {sorted(failed)} ({mode}, run {n}); resume with --resume {path}")
            entry["modes"][mode] = results
            _save(path, report)
    report["summary"] = summarize(report, TriagePolicy.from_env())
    _save(path, report)
    return path


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("profile", type=Path, nargs="?")
    parser.add_argument("--notes", type=Path)
    parser.add_argument("--overrides", type=Path, action="append")
    parser.add_argument("--hold-out-modes", action="store_true")
    parser.add_argument("--modes", nargs="+", choices=JEV_FACT_MODES, default=["full", "identity"])
    parser.add_argument("--version", type=int, help="wording version (default: the active one; 0 = built-in)")
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--resume", type=Path)
    parser.add_argument("--report", type=Path, help="only print the scores of a saved file (no calls)")
    args = parser.parse_args()
    if args.report:
        path = args.report
    else:
        if not args.profile or not args.notes:
            parser.error("give PROFILE and --notes (or --report FILE)")
        path = run(args)
    print_summary(summarize(json.loads(path.read_text(encoding="utf-8")), TriagePolicy.from_env()))
    print(f"\nFile: {path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
