"""
backend/scripts/draft_question_set.py
======================================
Try tailored triage questions locally, without the server or the database
(docs/tailored-triage-design.md).

1. Validates a system profile file (YAML or JSON, required) and, with
   --notes, a Markdown notes file (optional).
2. Asks the AI (Groq) for a draft question set based on them, and validates
   the draft's shape.
3. With --calibrate: runs the draft and the built-in questions through Jev
   on the labelled sample alerts plus the profile's own samples, and prints
   the calibration gate result (2 Jev calls per sample).
4. With --compare-notes: tests whether the notes improve the drafts. Drafts
   from the same profile once WITHOUT and once WITH the notes, calibrates
   both and the built-in questions on the same alerts, and prints them side
   by side (3 Jev calls per sample). --repeat N does that N times, since the
   AI and Jev don't answer the same way every time.

Nothing is saved or activated: going live still needs the API's approval
steps. Drafts and results are written to docs/calibration/ for review.

Run from backend/:
    python -m scripts.draft_question_set samples/profiles/shopfast.yaml
    python -m scripts.draft_question_set samples/profiles/shopfast.yaml --calibrate
    python -m scripts.draft_question_set samples/profiles/shopfast.yaml --notes samples/profiles/shopfast-notes.md --calibrate
    python -m scripts.draft_question_set samples/profiles/shopfast.yaml --notes samples/profiles/shopfast-notes.md --compare-notes --repeat 3
    python -m scripts.draft_question_set PROFILE --calibrate --limit 6     # fewer Jev calls
    python -m scripts.draft_question_set PROFILE --calibrate --from-draft ../docs/calibration/question-draft-<time>.json

If Jev is slow, raise JEV_TIMEOUT_S in backend/.env (seconds per call, default 10).
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()

from engine.calibration import compare_many, compare_question_sets  # noqa: E402
from engine.question_drafter import DraftError, draft_question_set  # noqa: E402
from engine.question_sets import (  # noqa: E402
    BUILTIN,
    QuestionSet,
    QuestionSetValidationError,
    diff_specs,
    validate_spec,
)
from engine.system_profile import (  # noqa: E402
    ProfileError,
    attach_notes,
    injection_warnings,
    parse_notes,
    parse_profile,
)
from engine.triage_policy import TriagePolicy  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
SAMPLES = ROOT / "samples" / "calibration" / "alerts.json"
OUT_DIR = ROOT.parent / "docs" / "calibration"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("profile", type=Path, help="the system profile (YAML or JSON)")
    parser.add_argument("--notes", type=Path, default=None, metavar="FILE.md",
                        help="optional Markdown notes given to the AI with the profile")
    parser.add_argument("--calibrate", action="store_true", help="also run the calibration gate with Jev")
    parser.add_argument("--compare-notes", action="store_true",
                        help="draft without and with --notes, and calibrate both against the built-in questions")
    parser.add_argument("--repeat", type=int, default=1, metavar="N", help="with --compare-notes: run it N times")
    parser.add_argument("--limit", type=int, default=None, help="use only the first N standard samples")
    parser.add_argument("--from-draft", type=Path, default=None, metavar="FILE",
                        help="calibrate a draft saved earlier instead of drafting a new one")
    args = parser.parse_args()
    if args.compare_notes and not args.notes:
        parser.error("--compare-notes needs --notes FILE.md")
    if args.repeat < 1:
        parser.error("--repeat must be at least 1")

    try:
        profile, sha = parse_profile(args.profile.read_bytes(), args.profile.name)
        notes, notes_sha = parse_notes(args.notes.read_bytes(), args.notes.name) if args.notes else (None, None)
    except ProfileError as exc:
        print("The profile isn't valid:")
        for e in exc.errors:
            print(f"  - {e}")
        return 1
    with_notes = attach_notes(profile, notes)
    print(f"Profile OK: {with_notes.summary()} (sha256 {sha[:12]}...)")
    for w in injection_warnings(with_notes):
        print(f"  warning: instruction-like text, treated as data: {w}")

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M")
    source = {"profile": str(args.profile), "profile_sha256": sha,
              "notes": str(args.notes) if args.notes else None, "notes_sha256": notes_sha}

    if args.compare_notes:
        return compare_notes(profile, with_notes, source, _samples(profile, args.limit), args.repeat,
                             OUT_DIR / f"notes-comparison-{stamp}.json")

    if args.from_draft:
        # Re-calibrate a saved draft (e.g. after Jev timed out) without drafting again.
        saved = json.loads(args.from_draft.read_text(encoding="utf-8"))
        try:
            spec = validate_spec(saved["questions"], known_service_ids=with_notes.known_ids())
        except (KeyError, QuestionSetValidationError) as exc:
            print(f"{args.from_draft} has no valid draft: {exc}")
            return 1
        out: dict = {**saved, "questions": spec}
        path = args.from_draft
        print(f"Using the saved draft {path}")
    else:
        draft = _draft(with_notes, "with notes" if notes else "")
        if draft is None:
            return 1
        for change in diff_specs(BUILTIN.spec, draft.spec):
            print(f"[{change['field']}]\n  before: {change['before']}\n  after:  {change['after']}\n")
        out = {**source, "model": draft.model, "rationale": draft.rationale, "questions": draft.spec}
        path = OUT_DIR / f"question-draft-{stamp}.json"
        # Saved straight away, so a failed calibration doesn't lose the draft.
        _save(path, out)
        print(f"Saved the draft: {path}")

    if args.calibrate:
        from engine.jev_check import classify

        samples = _samples(profile, args.limit)
        print(f"\nCalibrating on {len(samples)} samples ({2 * len(samples)} Jev calls)...")
        result = compare_question_sets(samples, QuestionSet(1, out["questions"]), BUILTIN,
                                       TriagePolicy.from_env(), classify)
        out["calibration"] = result
        for sample_id, error in sorted(result["failed_samples"].items()):
            print(f"  {sample_id}: Jev didn't answer ({error})")
        print(_line("built-in (v0)", result["baseline"]["metrics"]))
        print(_line("draft", result["candidate"]["metrics"]))
        _print_gate(result["gate"])
        _save(path, out)
        print(f"\nSaved the calibration: {path}")
        if result["failed_samples"]:
            print("Some alerts failed; try again later with:\n"
                  f"  python -m scripts.draft_question_set {args.profile} --calibrate --from-draft {path}")
    return 0


def compare_notes(profile, with_notes, source: dict, samples: list[dict], repeat: int, path: Path) -> int:
    """Draft without and with the notes, ``repeat`` times, and calibrate each pair."""
    from engine.jev_check import classify

    policy = TriagePolicy.from_env()
    report: dict = {**source, "policy": policy.__dict__, "samples": len(samples), "runs": []}
    print(f"Comparing drafts without and with the notes: {repeat} run(s), {len(samples)} samples, "
          f"{3 * len(samples)} Jev calls per run.")
    for run in range(1, repeat + 1):
        print(f"\n=== Run {run} of {repeat} ===")
        drafts = {"without_notes": _draft(profile, "without notes"), "with_notes": _draft(with_notes, "with notes")}
        entry: dict = {"run": run, "drafts": {name: None if d is None else {
            "model": d.model, "rationale": d.rationale, "questions": d.spec} for name, d in drafts.items()}}
        candidates = {name: QuestionSet(i, d.spec) for i, (name, d) in enumerate(drafts.items(), 1) if d}
        if candidates:
            result = compare_many(samples, candidates, BUILTIN, policy, classify)
            entry["calibration"] = result
            for sample_id, error in sorted(result["failed_samples"].items()):
                print(f"  {sample_id}: Jev didn't answer ({error})")
            print(_line("built-in (v0)", result["baseline"]["metrics"]))
            for name, c in result["candidates"].items():
                print(_line(name.replace("_", " "), c["metrics"]) + ("  gate PASSED" if c["gate"]["passed"]
                                                                    else "  gate FAILED"))
                for f in c["gate"]["failures"]:
                    print(f"      - {f}")
        report["runs"].append(entry)
        _save(path, report)  # after every run, so an interruption keeps what's done

    report["summary"] = _summary(report["runs"])
    _save(path, report)
    print(f"\n=== Summary over {repeat} run(s) ===")
    print(f"{'':16}{'category right':>16}{'severity exact':>16}{'missed serious':>16}"
          f"{'unknown not rev.':>18}{'reviews':>9}{'gate passed':>13}")
    for name, s in report["summary"].items():
        print(f"{name.replace('_', ' '):16}{s['category_correct']:>16}{s['severity_exact']:>16}"
              f"{s['missed_serious']:>16}{s['unknown_not_reviewed']:>18}{s['reviews']:>9}{s['gate_passed']:>13}")
    print(f"\nSaved: {path}")
    return 0


def _summary(runs: list[dict]) -> dict:
    """Average per set over the runs that have it (built-in, without and with notes)."""
    rows: dict[str, list[dict]] = {"built_in": [], "without_notes": [], "with_notes": []}
    gates: dict[str, list[bool]] = {"without_notes": [], "with_notes": []}
    for r in runs:
        cal = r.get("calibration")
        if not cal:
            continue
        rows["built_in"].append(cal["baseline"]["metrics"])
        for name, c in cal["candidates"].items():
            rows[name].append(c["metrics"])
            gates[name].append(c["gate"]["passed"])

    def avg(ms: list[dict], key: str, count: bool = False) -> str:
        if not ms:
            return "-"
        vals = [len(m[key]) if count else m[key] for m in ms]
        mean = sum(vals) / len(vals)
        total = sum(m["total"] for m in ms) / len(ms)
        return f"{mean:.1f}" + (f"/{total:.0f}" if key in ("category_correct", "severity_exact") else "")

    out = {}
    for name, ms in rows.items():
        out[name] = {
            "runs": len(ms),
            "category_correct": avg(ms, "category_correct"),
            "severity_exact": avg(ms, "severity_exact"),
            "missed_serious": avg(ms, "missed_serious", count=True),
            "unknown_not_reviewed": avg(ms, "unknown_not_reviewed", count=True),
            "reviews": avg(ms, "reviews"),
            "gate_passed": f"{sum(gates[name])}/{len(gates[name])}" if name in gates else "-",
        }
    return out


def _draft(profile, label: str):
    print(f"Drafting with the AI{' (' + label + ')' if label else ''}...")
    try:
        draft = draft_question_set(profile, BUILTIN)
    except DraftError as exc:
        print(f"  No draft: {exc}")
        for e in exc.errors:
            print(f"    - {e}")
        return None
    print(f"  Accepted after {draft.attempts} attempt(s) from {draft.model}. {draft.rationale}")
    return draft


def _samples(profile, limit: int | None) -> list[dict]:
    samples = json.loads(SAMPLES.read_text(encoding="utf-8"))["alerts"][:limit]
    return samples + [{"id": f"profile-{i:02}", **s.model_dump()} for i, s in enumerate(profile.sample_alerts, 1)]


def _line(label: str, m: dict) -> str:
    return (f"  {label:14} category {m['category_correct']}/{m['total']}, severity exact "
            f"{m['severity_exact']}/{m['total']}, within one {m['severity_within_one']}/{m['total']}, "
            f"missed serious {len(m['missed_serious'])}, unknown not reviewed {len(m['unknown_not_reviewed'])}, "
            f"reviews {m['reviews']}")


def _print_gate(gate: dict) -> None:
    print("Gate:", "PASSED" if gate["passed"] else "FAILED")
    for f in gate["failures"]:
        print(f"  - {f}")


def _save(path: Path, data: dict) -> None:
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    sys.exit(main())
