"""
backend/scripts/wording_batch.py
================================
Compare whole wordings (question sets) on the same labelled alerts, several
runs each, with the facts Jev gets live (AEGIS_JEV_FACTS). Each wording is a
saved version (read from Supabase, never changed), 0 for the built-in, or a
JSON file with a "questions" object.

Same scoring as scripts.facts_batch (category, severity exact / too high /
too low, missed serious, AI runs, reviews, alert-by-alert differences), plus
the gate's no-downgrade rule against the first wording.

Run from backend/ (wordings x runs x N Jev calls):
    python -m scripts.wording_batch PROFILE --notes NOTES --overrides ... --hold-out-modes --runs 3 --wording v3=3 --wording levels=../docs/calibration/levels-draft-20261208.json
    python -m scripts.wording_batch --report ../docs/calibration/wording-batch-<time>.json   # no calls
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()

from engine.calibration import collect_results, serious_downgrades  # noqa: E402
from engine.profile_alerts import build_alert_set, profile_facts, samples_for_calibration  # noqa: E402
from engine.question_sets import validate_spec  # noqa: E402
from engine.system_profile import attach_notes, parse_notes, parse_profile  # noqa: E402
from engine.triage_policy import TriagePolicy  # noqa: E402
from scripts.compare_configs import OUT_DIR, SAMPLES, _save  # noqa: E402
from scripts.facts_batch import _wording, print_summary, summarize  # noqa: E402


def load_wording(spec: str) -> dict:
    """``NAME=VERSION`` or ``NAME=path/to/file.json``."""
    name, _, source = spec.partition("=")
    if not name or not source:
        raise SystemExit(f"--wording must be NAME=VERSION or NAME=FILE, not {spec!r}")
    if source.isdigit():
        qs = _wording(int(source))
        return {"name": name, "source": f"version {qs.version}", "questions": qs.spec}
    data = json.loads(Path(source).read_text(encoding="utf-8"))
    return {"name": name, "source": source, "questions": validate_spec(data.get("questions", data))}


def downgrades(report: dict) -> dict:
    """Per wording after the first, per run: serious alerts rated lower than the first wording rates them."""
    first = report["modes"][0]
    return {name: [serious_downgrades(e["modes"][name], e["modes"][first]) for e in report["runs"]
                   if name in e["modes"] and first in e["modes"]] for name in report["modes"][1:]}


def run(args) -> Path:
    from engine.jev_check import JEV_MODEL, classify
    from engine.question_sets import QuestionSet

    if args.resume:
        path, report = args.resume, json.loads(args.resume.read_text(encoding="utf-8"))
    else:
        path, report = OUT_DIR / f"wording-batch-{datetime.now(timezone.utc).strftime('%Y%m%d-%H%M')}.json", None
    profile, sha = parse_profile(args.profile.read_bytes(), args.profile.name)
    notes, _ = parse_notes(args.notes.read_bytes(), args.notes.name)
    with_notes = attach_notes(profile, notes)
    standard = json.loads(SAMPLES.read_text(encoding="utf-8"))["alerts"]
    overrides = [o for p in args.overrides or [] for o in json.loads(p.read_text(encoding="utf-8"))]
    samples = samples_for_calibration(build_alert_set(with_notes, standard, overrides),
                                      hold_out_modes=args.hold_out_modes)
    facts = profile_facts(profile)
    if report is None:
        wordings = [load_wording(w) for w in args.wording]
        report = {"profile": str(args.profile), "profile_sha256": sha,
                  "overrides": [str(p) for p in args.overrides or []], "hold_out_modes": args.hold_out_modes,
                  "jev_model": JEV_MODEL, "samples": len(samples), "alert_ids": [s["id"] for s in samples],
                  "wordings": wordings, "modes": [w["name"] for w in wordings], "runs": []}
    sets = {w["name"]: QuestionSet(900 + i, w["questions"]) for i, w in enumerate(report["wordings"])}
    print(f"{len(samples)} alerts, wordings {', '.join(sets)}, {args.runs} runs", flush=True)
    done = {e["run"]: e for e in report["runs"]}
    for n in range(1, args.runs + 1):
        entry = done.get(n)
        if entry is None:
            entry = {"run": n, "modes": {}}
            report["runs"].append(entry)
        for name, qs in sets.items():
            if name in entry["modes"]:
                continue
            print(f"Run {n}: {name}...", flush=True)
            results, failed = collect_results(samples, classify, qs, facts)
            if failed:
                raise SystemExit(f"Jev failed on {sorted(failed)} ({name}, run {n}); resume with --resume {path}")
            entry["modes"][name] = results
            _save(path, report)
    report["summary"] = summarize(report, TriagePolicy.from_env())
    report["downgrades"] = downgrades(report)
    _save(path, report)
    return path


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("profile", type=Path, nargs="?")
    parser.add_argument("--notes", type=Path)
    parser.add_argument("--overrides", type=Path, action="append")
    parser.add_argument("--hold-out-modes", action="store_true")
    parser.add_argument("--wording", action="append", default=[],
                        help="NAME=VERSION or NAME=FILE; the first is the reference (repeat, at least 2)")
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--resume", type=Path)
    parser.add_argument("--report", type=Path, help="only print the scores of a saved file (no calls)")
    args = parser.parse_args()
    if args.report:
        path = args.report
    else:
        if not args.profile or not args.notes or len(args.wording) < 2:
            parser.error("give PROFILE, --notes and at least two --wording (or --report FILE)")
        path = run(args)
    report = json.loads(path.read_text(encoding="utf-8"))
    print_summary(summarize(report, TriagePolicy.from_env()))
    for name, per_run in downgrades(report).items():
        print(f"\nSerious alerts {name} rates lower than {report['modes'][0]}: " +
              "; ".join(f"run {i}: {', '.join(d) or 'none'}" for i, d in enumerate(per_run, 1)))
    print(f"\nFile: {path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
