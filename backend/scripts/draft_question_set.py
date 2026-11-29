"""
backend/scripts/draft_question_set.py
======================================
Try tailored triage questions locally, without the server or the database
(docs/tailored-triage-design.md).

1. Validates a system profile file.
2. Asks the AI (Groq) for a draft question set based on it, and validates
   the draft's shape.
3. With --calibrate: runs the draft and the built-in questions through Jev
   on the labelled sample alerts plus the profile's own samples, and prints
   the calibration gate result (2 Jev calls per sample).

Nothing is saved or activated: going live still needs the API's approval
steps. The draft is written to docs/calibration/ so it can be reviewed.

Run from backend/:
    python -m scripts.draft_question_set samples/profiles/shopfast.yaml
    python -m scripts.draft_question_set samples/profiles/shopfast.yaml --calibrate
    python -m scripts.draft_question_set PROFILE --calibrate --limit 6     # fewer Jev calls
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()

from engine.calibration import compare_question_sets  # noqa: E402
from engine.question_drafter import DraftError, draft_question_set  # noqa: E402
from engine.question_sets import BUILTIN, QuestionSet, diff_specs  # noqa: E402
from engine.system_profile import ProfileError, injection_warnings, parse_profile  # noqa: E402
from engine.triage_policy import TriagePolicy  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
SAMPLES = ROOT / "samples" / "calibration" / "alerts.json"
OUT_DIR = ROOT.parent / "docs" / "calibration"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("profile", type=Path)
    parser.add_argument("--calibrate", action="store_true", help="also run the calibration gate with Jev")
    parser.add_argument("--limit", type=int, default=None, help="use only the first N standard samples")
    args = parser.parse_args()

    try:
        profile, sha = parse_profile(args.profile.read_bytes(), args.profile.name)
    except ProfileError as exc:
        print("The profile isn't valid:")
        for e in exc.errors:
            print(f"  - {e}")
        return 1
    print(f"Profile OK: {profile.summary()} (sha256 {sha[:12]}...)")
    for w in injection_warnings(profile):
        print(f"  warning: instruction-like text, treated as data: {w}")

    print("Drafting with the AI...")
    try:
        draft = draft_question_set(profile, BUILTIN)
    except DraftError as exc:
        print(f"No draft: {exc}")
        for e in exc.errors:
            print(f"  - {e}")
        return 1
    print(f"Draft accepted after {draft.attempts} attempt(s) from {draft.model}.")
    print(f"Rationale: {draft.rationale}\n")
    for change in diff_specs(BUILTIN.spec, draft.spec):
        print(f"[{change['field']}]\n  before: {change['before']}\n  after:  {change['after']}\n")

    out: dict = {"profile": str(args.profile), "profile_sha256": sha, "model": draft.model,
                 "rationale": draft.rationale, "questions": draft.spec}

    if args.calibrate:
        from engine.jev_check import classify

        samples = json.loads(SAMPLES.read_text(encoding="utf-8"))["alerts"][: args.limit]
        samples += [{"id": f"profile-{i:02}", **s.model_dump()} for i, s in enumerate(profile.sample_alerts, 1)]
        print(f"Calibrating on {len(samples)} samples ({2 * len(samples)} Jev calls)...")
        result = compare_question_sets(samples, QuestionSet(1, draft.spec), BUILTIN,
                                       TriagePolicy.from_env(), classify)
        out["calibration"] = result
        for name in ("baseline", "candidate"):
            m = result[name]["metrics"]
            label = "built-in (v0)" if name == "baseline" else "draft"
            print(f"  {label:14} category {m['category_correct']}/{m['total']}, severity exact "
                  f"{m['severity_exact']}/{m['total']}, within one {m['severity_within_one']}/{m['total']}, "
                  f"missed serious {len(m['missed_serious'])}, reviews {m['reviews']}")
        gate = result["gate"]
        print("Gate:", "PASSED" if gate["passed"] else "FAILED")
        for f in gate["failures"]:
            print(f"  - {f}")

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M")
    path = OUT_DIR / f"question-draft-{stamp}.json"
    path.write_text(json.dumps(out, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\nSaved: {path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
