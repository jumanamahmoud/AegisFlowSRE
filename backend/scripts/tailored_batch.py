"""
backend/scripts/tailored_batch.py
=================================
Does a tailored draft (scope "tailored") help on a system it has only read
about? (2026-12-08)

Arms, each scored on the same labelled alerts in every run, with the facts
Jev gets live:

* ``builtin_now``  the built-in questions plus the fixed "rate it as it is
                   now" sentence (what version 3 is): the reference
* ``rubric``       the same, with the severity levels of engine.severity_rubric
                   in their generic words (no AI): what the fixed skeleton
                   does on its own
* ``tailored``     a fresh AI draft per run: the category question reworded
                   for this system, and the rubric's three terms named for it
* any ``--wording NAME=VERSION|FILE`` (e.g. the hand-written version 4)

The alerts include the profile's level-boundary alerts (source "rubric"),
labelled by the same rubric. Scored like scripts.facts_batch, plus serious
alerts rated lower than the reference (the gate's no-downgrade rule).

Run from backend/ (per run: 1 draft, arms x N Jev calls):
    python -m scripts.tailored_batch samples/profiles/parcelroute-20261208.yaml --notes samples/profiles/parcelroute-20261208-notes.md --hold-out-modes --runs 3
    python -m scripts.tailored_batch --report ../docs/calibration/tailored-batch-<time>.json   # no calls
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()

from engine.calibration import collect_results  # noqa: E402
from engine.profile_alerts import build_alert_set, profile_facts, samples_for_calibration  # noqa: E402
from engine.question_drafter import with_now_not_later, with_rubric_levels  # noqa: E402
from engine.question_sets import BUILTIN, QuestionSet, QuestionSetValidationError, validate_spec  # noqa: E402
from engine.system_profile import attach_notes, parse_notes, parse_profile  # noqa: E402
from engine.triage_policy import TriagePolicy  # noqa: E402
from scripts.compare_configs import OUT_DIR, SAMPLES, _draft, _save  # noqa: E402
from scripts.facts_batch import print_summary, summarize  # noqa: E402
from scripts.wording_batch import downgrades, load_wording  # noqa: E402

FIXED = ("builtin_now", "rubric")


def run(args) -> Path:
    from engine.jev_check import JEV_MODEL, classify

    if args.resume:
        path, report = args.resume, json.loads(args.resume.read_text(encoding="utf-8"))
    else:
        path = OUT_DIR / f"tailored-batch-{datetime.now(timezone.utc).strftime('%Y%m%d-%H%M')}.json"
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
        extra = [load_wording(w) for w in args.wording]
        report = {"profile": str(args.profile), "profile_sha256": sha, "notes": str(args.notes),
                  "notes_sha256": notes_sha, "overrides": [str(p) for p in args.overrides or []],
                  "hold_out_modes": args.hold_out_modes, "jev_model": JEV_MODEL, "samples": len(samples),
                  "alert_ids": [s["id"] for s in samples],
                  "fixed": {"builtin_now": with_now_not_later(BUILTIN.spec),
                            "rubric": with_rubric_levels(None, BUILTIN)},
                  "wordings": extra, "modes": [*FIXED, "tailored", *(w["name"] for w in extra)], "runs": []}
    print(f"{len(samples)} alerts, {args.runs} runs, arms {', '.join(report['modes'])}", flush=True)
    sets = {name: QuestionSet(-1 - i, spec) for i, (name, spec) in enumerate(report["fixed"].items())}
    sets |= {w["name"]: QuestionSet(900 + i, w["questions"]) for i, w in enumerate(report["wordings"])}

    done = {e["run"]: e for e in report["runs"]}
    for n in range(1, args.runs + 1):
        entry = done.get(n)
        if entry is None:
            entry = {"run": n, "modes": {}}
            report["runs"].append(entry)
        if "draft" not in entry:
            print(f"Run {n}: drafting...", flush=True)
            draft = _draft(with_notes, "tailored")
            if draft is None:
                raise SystemExit(f"no valid draft; try again later (--resume {path})")
            try:
                validate_spec(draft.spec, known_service_ids=with_notes.known_ids())
                problems = []
            except QuestionSetValidationError as exc:
                problems = exc.errors
            entry["draft"] = {"model": draft.model, "attempts": draft.attempts, "rationale": draft.rationale,
                              "levels": draft.spec["severity"]["levels"], "problems": problems, "spec": draft.spec}
            _save(path, report)
        run_sets = {**sets, "tailored": QuestionSet(100 + n, entry["draft"]["spec"])}
        for name in report["modes"]:
            if name in entry["modes"]:
                continue
            print(f"Run {n}: {name}...", flush=True)
            results, failed = collect_results(samples, classify, run_sets[name], facts)
            if failed:
                raise SystemExit(f"Jev failed on {sorted(failed)} ({name}, run {n}); resume with --resume {path}")
            entry["modes"][name] = results
            _save(path, report)
    report["summary"] = summarize(report, TriagePolicy.from_env())
    report["downgrades"] = downgrades(report)
    _save(path, report)
    return path


def by_source(report: dict) -> dict:
    """Severity exactly right per arm, split by where the alert came from
    (gen-rubric-* = level-boundary alerts), mean over runs."""
    out: dict = {}
    for name in report["modes"]:
        groups: dict = {}
        for entry in report["runs"]:
            for r in entry["modes"].get(name, []):
                key = "boundary" if r["id"].startswith("gen-rubric-") else "other"
                g = groups.setdefault(key, [0, 0])
                g[0] += r["severity_score"] == r["expected_severity"]
                g[1] += 1
        runs = sum(name in e["modes"] for e in report["runs"]) or 1
        out[name] = {k: f"{v[0] / runs:.1f}/{v[1] // runs}" for k, v in groups.items()}
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("profile", type=Path, nargs="?")
    parser.add_argument("--notes", type=Path)
    parser.add_argument("--overrides", type=Path, action="append")
    parser.add_argument("--hold-out-modes", action="store_true")
    parser.add_argument("--wording", action="append", default=[], help="extra arm: NAME=VERSION or NAME=FILE")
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
    report = json.loads(path.read_text(encoding="utf-8"))
    print_summary(summarize(report, TriagePolicy.from_env()))
    for name, per_run in downgrades(report).items():
        print(f"\nSerious alerts {name} rates lower than {report['modes'][0]}: " +
              "; ".join(f"run {i}: {', '.join(d) or 'none'}" for i, d in enumerate(per_run, 1)))
    print("\nSeverity exactly right, boundary alerts vs the rest (mean per run):")
    for name, g in by_source(report).items():
        print(f"  {name:12} " + ", ".join(f"{k} {v}" for k, v in sorted(g.items())))
    print("\nLevels the AI filled in (Moderate, Critical):")
    for e in report["runs"]:
        if "draft" in e:
            print(f"  run {e['run']}: {e['draft']['levels'][1].split(': ', 1)[1]}\n"
                  f"         {e['draft']['levels'][3].split(': ', 1)[1]}")
    print(f"\nFile: {path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
