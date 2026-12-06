"""
backend/scripts/category_batch.py
==================================
A small batch of Configuration B (category-only drafts), each scored twice on
the same labelled alerts: without and with the service facts Jev gets in the
live pipeline (step A: tier, purpose, dependencies, known failure modes).

* The facts come from the profile, through the pipeline's own
  ``engine.service_facts``, so no service map is needed.
* Every draft is checked again: fixed shape, no invented services, no
  instruction-like text, severity and escalation identical to the built-in.
* The built-in questions are scored once per arm, as that arm's reference.
* Jev answers come from the score cache when they can, and everything is
  saved after each step (--resume continues).

--alerts profile tests on alerts that match the profile's own services
instead of the fixed ones (see engine/profile_alerts.py).

Run from backend/ (per run: 1 draft, one Jev call per alert per arm):
    python -m scripts.category_batch samples/profiles/shopfast.yaml --notes samples/profiles/shopfast-notes.md --runs 5
    python -m scripts.category_batch samples/profiles/shopfast-20261203.yaml --notes samples/profiles/shopfast-20261203-notes.md --alerts profile --runs 5
    python -m scripts.category_batch --report ../docs/calibration/category-batch-<time>.json   # no calls
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()

from engine.calibration import collect_results, evaluate, gate_check  # noqa: E402
from engine.question_sets import (  # noqa: E402
    BUILTIN,
    BUILTIN_SPEC,
    QuestionSet,
    QuestionSetValidationError,
    validate_spec,
)
from engine.score_cache import ScoreCache, cached_classifier, wording_hash  # noqa: E402
from engine.profile_alerts import ProfileGraph, build_alert_set, profile_facts, samples_for_calibration  # noqa: E402,F401
from engine.system_profile import attach_notes, parse_notes, parse_profile  # noqa: E402
from engine.triage_policy import TriagePolicy  # noqa: E402
from scripts.compare_configs import DEFAULT_CACHE, OUT_DIR, SAMPLES, _draft, _save, _stats  # noqa: E402

ARMS = ("no_facts", "facts")


def check_draft(spec: dict, known_ids: set[str]) -> list[str]:
    """Every guardrail again, plus the Configuration B lock. Empty = fine."""
    problems: list[str] = []
    try:
        validate_spec(spec, known_service_ids=known_ids)
    except QuestionSetValidationError as exc:
        problems += exc.errors
    for key in ("severity", "needs_escalation"):
        if spec.get(key) != BUILTIN_SPEC[key]:
            problems.append(f"{key}: differs from the built-in wording")
    return problems


def summarize(report: dict, policy: TriagePolicy) -> dict:
    out: dict = {"policy": policy.__dict__, "arms": {}}
    for arm in ARMS:
        if arm not in report["baseline"]:
            continue
        base_results = report["baseline"][arm]["results"]
        base = evaluate(base_results, policy)
        runs = []
        for r in report["runs"]:
            a = r.get("arms", {}).get(arm)
            if not a:
                continue
            failed = set(a["failed_samples"])
            m = evaluate(a["results"], policy)
            gate = gate_check(m, evaluate([x for x in base_results if x["id"] not in failed], policy))
            if failed:  # an incomplete run never passes
                gate = {"passed": False, "failures": [f"no answer for {', '.join(sorted(failed))}"] + gate["failures"]}
            runs.append({"run": r["run"], **m.as_dict(), "gate": gate})
        out["arms"][arm] = {
            "baseline": base.as_dict(), "runs": runs,
            "category_correct": _stats([x["category_correct"] for x in runs]),
            "missed_serious": _stats([len(x["missed_serious"]) for x in runs]),
            "unknown_not_reviewed": _stats([len(x["unknown_not_reviewed"]) for x in runs]),
            "reviews": _stats([x["reviews"] for x in runs]),
            "ai_runs": _stats([x["ai_runs"] for x in runs]),
            "gate_passes": sum(x["gate"]["passed"] for x in runs),
        }
    return out


def print_summary(s: dict) -> None:
    print(f"\nEscalation threshold {s['policy']['escalation_threshold']}")
    for arm, a in s["arms"].items():
        b = a["baseline"]
        print(f"[{arm}] built-in: category {b['category_correct']}/{b['total']}, missed {b['missed_serious']}, "
              f"unknown not reviewed {b['unknown_not_reviewed']}, reviews {b['reviews']}, AI runs {b['ai_runs']}")
        for r in a["runs"]:
            print(f"   run {r['run']}: category {r['category_correct']}/{r['total']}, missed {r['missed_serious']}, "
                  f"unknown not reviewed {r['unknown_not_reviewed']}, reviews {r['reviews']}, "
                  f"gate {'PASS' if r['gate']['passed'] else 'fail: ' + '; '.join(r['gate']['failures'])}")
        if a["runs"]:
            print(f"   mean: category {a['category_correct']['mean']:.2f} "
                  f"({a['category_correct']['min']}-{a['category_correct']['max']}), missed "
                  f"{a['missed_serious']['mean']:.2f} (worst {a['missed_serious']['max']}), unknown not reviewed "
                  f"{a['unknown_not_reviewed']['mean']:.2f}, reviews {a['reviews']['mean']:.1f}, AI runs "
                  f"{a['ai_runs']['mean']:.1f}, gate {a['gate_passes']}/{len(a['runs'])}")


def run_batch(args) -> Path:
    from engine.jev_check import JEV_MODEL, classify

    profile, sha = parse_profile(args.profile.read_bytes(), args.profile.name)
    notes, notes_sha = parse_notes(args.notes.read_bytes(), args.notes.name)
    with_notes = attach_notes(profile, notes)
    standard = json.loads(SAMPLES.read_text(encoding="utf-8"))["alerts"]
    alert_set = None
    if args.alerts == "profile":
        # Alerts that match this profile (engine/profile_alerts.py); the notes add ids it may name.
        overrides = json.loads(args.overrides.read_text(encoding="utf-8")) if args.overrides else []
        alert_set = build_alert_set(with_notes, standard, overrides)
        samples = samples_for_calibration(alert_set, hold_out_modes=args.hold_out_modes)
        print(f"{len(samples)} profile-matched alerts {alert_set['counts']}; "
              f"{len(alert_set['excluded'])} alerts left out"
              + ("; failure modes held out of their own alerts' facts" if args.hold_out_modes else ""), flush=True)
    else:
        samples = standard + [{"id": f"profile-{i:02}", **s.model_dump()}
                              for i, s in enumerate(profile.sample_alerts, 1)]
    cache = ScoreCache(args.cache)
    jev = cached_classifier(classify, cache, samples, JEV_MODEL)
    facts_fns = {"no_facts": None, "facts": profile_facts(profile)}

    if args.resume:
        path, report = args.resume, json.loads(args.resume.read_text(encoding="utf-8"))
    else:
        path = OUT_DIR / f"category-batch-{datetime.now(timezone.utc).strftime('%Y%m%d-%H%M')}.json"
        report = {"profile": str(args.profile), "profile_sha256": sha, "notes": str(args.notes),
                  "notes_sha256": notes_sha, "draft_model": args.draft_model, "jev_model": JEV_MODEL,
                  "samples": len(samples), "alerts": args.alerts, "hold_out_modes": args.hold_out_modes, "alert_set": alert_set,
                  "baseline": {}, "runs": []}
    report["facts"] = {sid: facts_fns["facts"](sid) for sid in sorted({s["service_id"] for s in samples})}

    for arm in ARMS:
        if arm not in report["baseline"]:
            results, failed = collect_results(samples, jev, BUILTIN, facts_fns[arm])
            if failed:
                raise SystemExit(f"Jev failed on {sorted(failed)} for the built-in questions ({arm}); run again later.")
            report["baseline"][arm] = {"results": results}
            _save(path, report)

    done = {r["run"]: r for r in report["runs"]}
    for run in range(1, args.runs + 1):
        entry = done.get(run)
        if entry is None:
            print(f"Run {run}/{args.runs}: drafting (category only)...", flush=True)
            draft = _draft(with_notes, "category")
            if draft is None:
                print("  no valid draft; skipped")
                continue
            entry = {"run": run, "model": draft.model, "attempts": draft.attempts, "rationale": draft.rationale,
                     "wording": wording_hash(draft.spec), "questions": draft.spec,
                     "problems": check_draft(draft.spec, with_notes.known_ids()), "arms": {}}
            report["runs"].append(entry)
            _save(path, report)
        for arm in ARMS:
            if arm in entry["arms"]:
                continue
            results, failed = collect_results(samples, jev, QuestionSet(run, entry["questions"]), facts_fns[arm])
            entry["arms"][arm] = {"results": results, "failed_samples": failed}
            _save(path, report)
        print(f"  {entry['model']}, {entry['attempts']} attempt(s), checks: {entry['problems'] or 'all passed'}",
              flush=True)
    report["cache"] = {"hits": cache.hits, "misses": cache.misses, "entries": len(cache)}
    _save(path, report)
    print(f"Score cache: {cache.hits} hits, {cache.misses} misses (= Jev calls).")
    return path


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("profile", type=Path, nargs="?")
    parser.add_argument("--notes", type=Path)
    parser.add_argument("--runs", type=int, default=5)
    parser.add_argument("--escalation-threshold", type=float, default=0.24)
    parser.add_argument("--draft-model", default="openai/gpt-oss-120b", help="pin the drafting model")
    parser.add_argument("--alerts", choices=("standard", "profile"), default="standard",
                        help="standard: the fixed calibration alerts plus the profile's samples. profile: alerts "
                             "that match the profile's services (engine/profile_alerts.py)")
    parser.add_argument("--overrides", type=Path, help="with --alerts profile: a JSON list of alert overrides "
                                                       "(exclude, relabel or add alerts by id)")
    parser.add_argument("--hold-out-modes", action="store_true",
                        help="with --alerts profile: score an alert made from a known failure mode without that "
                             "mode in its facts, so the facts arm doesn't just match the alert to its source text")
    parser.add_argument("--cache", type=Path, default=DEFAULT_CACHE)
    parser.add_argument("--resume", type=Path, help="continue an interrupted category-batch-<time>.json")
    parser.add_argument("--report", type=Path, help="only print the scores of a saved batch (no calls)")
    args = parser.parse_args()
    if args.report:
        path = args.report
    else:
        if not args.profile or not args.notes:
            parser.error("give PROFILE and --notes (or --report FILE)")
        os.environ["GROQ_MODELS"] = args.draft_model  # read when the Groq client is first created
        path = run_batch(args)
    policy = replace(TriagePolicy.from_env(), escalation_threshold=args.escalation_threshold)
    print_summary(summarize(json.loads(path.read_text(encoding="utf-8")), policy))
    print(f"\nFile: {path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
