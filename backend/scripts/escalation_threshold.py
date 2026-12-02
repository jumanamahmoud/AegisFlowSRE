"""
backend/scripts/escalation_threshold.py
========================================
Look at the escalation threshold on its own, using Jev scores already saved
in docs/calibration/ (no Jev calls).

An alert runs the AI analysis when severity >= AEGIS_SEVERITY_THRESHOLD or
escalation >= AEGIS_ESCALATION_THRESHOLD. So a serious alert (labelled High
or Critical) that Jev rates below High is caught only by its escalation
score. This script:

1. lists the built-in (v0) escalation score of every sample alert, over
   every saved run
2. finds the boundary: the lowest escalation of a serious alert that relies
   on it, and the highest escalation of a non-serious alert (which would
   start running the AI if the threshold fell below it)
3. tries every threshold from 0.20 to 0.60, and scores the built-in wording
   and every saved draft (gate pass/fail, missed serious) under the current
   and the calibrated threshold

Run from backend/:
    python -m scripts.escalation_threshold
    python -m scripts.escalation_threshold --out ../docs/calibration/escalation-threshold.md
"""

from __future__ import annotations

import argparse
import json
from dataclasses import replace
from pathlib import Path

from engine.calibration import evaluate, gate_check
from engine.triage_policy import TriagePolicy

ROOT = Path(__file__).resolve().parent.parent
CAL_DIR = ROOT.parent / "docs" / "calibration"
SAMPLES = ROOT / "samples" / "calibration" / "alerts.json"


def load_runs(paths: list[Path]) -> list[dict]:
    """Every saved run as {"label", "baseline": results, "candidates": {name: results}}."""
    runs = []
    for path in paths:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        name = path.stem
        if "calibration" in data and "results" in data["calibration"]:
            cal = data["calibration"]
            runs.append({"label": name, "baseline": cal["results"]["baseline"],
                         "candidates": {"draft": cal["results"]["candidate"]}})
        elif "runs" in data and data["runs"] and "candidates" in (data["runs"][0].get("calibration") or {}):
            for r in data["runs"]:
                cal = r.get("calibration")
                if cal:
                    runs.append({"label": f"{name} run {r['run']}", "baseline": cal["baseline"]["results"],
                                 "candidates": {n: c["results"] for n, c in cal["candidates"].items()}})
        elif isinstance(data.get("baseline"), dict) and "runs" in data:  # scripts/compare_configs.py
            for r in data["runs"]:
                cands = {k: c["results"] for k, c in (r.get("configs") or {}).items() if c.get("results")}
                if cands:
                    runs.append({"label": f"{name} run {r['run']}", "baseline": data["baseline"]["results"],
                                 "candidates": cands})
    return runs


def distinct_baselines(runs: list[dict]) -> list[list[dict]]:
    """The built-in runs, counting one that several drafts share only once."""
    seen, out = set(), []
    for r in runs:
        key = json.dumps(r["baseline"], sort_keys=True)
        if key not in seen:
            seen.add(key)
            out.append(r["baseline"])
    return out


def boundary(baselines: list[list[dict]], policy: TriagePolicy) -> dict:
    """Escalation scores that decide the outcome, over every built-in run.

    ``serious_low``: serious alerts Jev rated below the severity threshold,
    so only escalation can send them to the AI. ``minor_low``: non-serious
    alerts below the severity threshold that are not going to review anyway
    (a review already runs the AI), so a threshold below their escalation
    would add a needless AI run.
    """
    serious_low, minor_low = [], []
    for results in baselines:
        for r in results:
            if r["severity_score"] >= policy.severity_threshold:
                continue
            if r["expected_severity"] >= 2:
                serious_low.append((r["escalation_noul"], r["id"]))
            elif not policy.review_reasons(r):
                minor_low.append((r["escalation_noul"], r["id"]))
    lowest_serious = min(serious_low, default=None)
    highest_minor = max(minor_low, default=None)
    return {
        "serious_low": sorted(serious_low),
        "minor_low": sorted(minor_low, reverse=True),
        "lowest_serious": lowest_serious,
        "highest_minor": highest_minor,
        "clean_gap": bool(lowest_serious and highest_minor and lowest_serious[0] > highest_minor[0]),
    }


def sweep(baselines: list[list[dict]], policy: TriagePolicy, lo: float = 0.20, hi: float = 0.60) -> list[dict]:
    """For each threshold: missed serious and needless AI runs, summed over the built-in runs."""
    rows = []
    t = lo
    while t <= hi + 1e-9:
        p = replace(policy, escalation_threshold=round(t, 2))
        ms = [evaluate(b, p) for b in baselines]
        rows.append({
            "threshold": round(t, 2),
            "runs_with_a_miss": sum(1 for m in ms if m.missed_serious),
            "missed_total": sum(len(m.missed_serious) for m in ms),
            "needless_ai_mean": sum(len(m.unnecessary_ai) for m in ms) / len(ms),
            "reviews_mean": sum(m.reviews for m in ms) / len(ms),
            "ai_runs_mean": sum(m.ai_runs for m in ms) / len(ms),
        })
        t += 0.01
    return rows


def calibrated_threshold(rows: list[dict], b: dict) -> float | None:
    """The middle of the gap between the highest non-serious escalation and
    the lowest serious one (rounded down to 0.01), so both sides keep a
    margin. Without a clean gap: the highest threshold that misses nothing."""
    if b["clean_gap"]:
        return int((b["highest_minor"][0] + b["lowest_serious"][0]) / 2 * 100) / 100
    safe = [r["threshold"] for r in rows if r["runs_with_a_miss"] == 0]
    return max(safe) if safe else None


def gate_table(runs: list[dict], policies: dict[str, TriagePolicy]) -> list[dict]:
    rows = []
    for run in runs:
        for name, results in run["candidates"].items():
            row = {"run": run["label"], "set": name}
            for pname, p in policies.items():
                base, cand = evaluate(run["baseline"], p), evaluate(results, p)
                row[pname] = {
                    "baseline_missed": base.missed_serious,
                    "missed": cand.missed_serious,
                    "gate": gate_check(cand, base)["passed"],
                    "category": f"{cand.category_correct}/{cand.total}",
                }
            rows.append(row)
    return rows


def report(runs: list[dict], policy: TriagePolicy, threshold: float | None = None) -> tuple[str, float | None]:
    baselines = distinct_baselines(runs)
    b = boundary(baselines, policy)
    rows = sweep(baselines, policy)
    middle = calibrated_threshold(rows, b)
    best = middle if threshold is None else threshold
    lines = [f"# Escalation threshold on its own ({len(baselines)} saved built-in runs)", ""]

    lines += ["## Built-in (v0) escalation score per alert", "",
              "Min / mean / max over the saved runs; \"sev < High\" counts the runs where Jev rated the "
              "alert below High, so only escalation could send it to the AI.", "",
              "| Alert | Label | Escalation min | mean | max | sev < High |", "|---|---|---|---|---|---|"]
    by_id: dict[str, list[dict]] = {}
    for results in baselines:
        for r in results:
            by_id.setdefault(r["id"], []).append(r)
    for aid in sorted(by_id, key=lambda i: (-by_id[i][0]["expected_severity"], i)):
        rs = by_id[aid]
        esc = [r["escalation_noul"] for r in rs]
        low = sum(1 for r in rs if r["severity_score"] < policy.severity_threshold)
        sev = ["Low", "Moderate", "High", "Critical"][rs[0]["expected_severity"]]
        mark = " **(serious)**" if rs[0]["expected_severity"] >= 2 else ""
        lines.append(f"| {aid}{mark} | {rs[0]['expected_category']}, {sev} | {min(esc):.2f} | "
                     f"{sum(esc) / len(esc):.2f} | {max(esc):.2f} | {low}/{len(rs)} |")

    ls, hm = b["lowest_serious"], b["highest_minor"]
    lines += ["", "## The boundary", "",
              f"- Lowest escalation of a serious alert rated below High: **{ls[0]:.2f}** ({ls[1]})" if ls else
              "- No serious alert was rated below High.",
              f"- Highest escalation of a non-serious alert rated below High and not already going to "
              f"review: **{hm[0]:.2f}** ({hm[1]})" if hm else
              "- No non-serious alert was rated below High outside review.",
              "- " + (f"Clean gap: any threshold above {hm[0]:.2f} and at most {ls[0]:.2f} misses nothing and adds "
                      f"no needless AI run. Calibrated threshold = the middle of the gap, rounded down: "
                      f"**{middle}**." if b["clean_gap"] else
                      "**The two overlap: no escalation threshold alone separates them.**"),
              "- Alerts already going to review (low confidence or `unknown`) run the AI whatever the "
              "threshold, so they don't count against a lower threshold.",
              "", "Serious alerts relying on escalation (built-in runs, lowest first): " +
              ", ".join(f"{i} {e:.2f}" for e, i in b["serious_low"][:12]),
              "", "Non-serious alerts with the highest escalation: " +
              ", ".join(f"{i} {e:.2f}" for e, i in b["minor_low"][:12])]

    lines += ["", "## Thresholds tried (built-in runs)", "",
              "| Escalation ≥ | Runs with a missed serious alert | Missed in total | Needless AI runs (mean) | "
              "Reviews (mean) | AI runs (mean) |", "|---|---|---|---|---|---|"]
    for r in rows:
        if round(r["threshold"] * 100) % 5 == 0 or abs(r["threshold"] - best) < 1e-9:
            flag = " ← current" if abs(r["threshold"] - policy.escalation_threshold) < 1e-9 else ""
            flag += " ← calibrated" if abs(r["threshold"] - best) < 1e-9 else ""
            lines.append(f"| {r['threshold']:.2f}{flag} | {r['runs_with_a_miss']}/{len(baselines)} | "
                         f"{r['missed_total']} | {r['needless_ai_mean']:.1f} | {r['reviews_mean']:.1f} | "
                         f"{r['ai_runs_mean']:.1f} |")

    if best is not None:
        cal_policy = replace(policy, escalation_threshold=best)
        table = gate_table(runs, {"current": policy, "calibrated": cal_policy})
        lines += ["", f"## Saved drafts under the current ({policy.escalation_threshold}) and calibrated "
                      f"({best}) threshold", "",
                  "| Run | Set | Built-in missed (current → calibrated) | Draft missed (current → calibrated) | "
                  "Gate (current → calibrated) |", "|---|---|---|---|---|"]
        for t in table:
            c, k = t["current"], t["calibrated"]
            lines.append(f"| {t['run']} | {t['set']} | {', '.join(c['baseline_missed']) or '0'} → "
                         f"{', '.join(k['baseline_missed']) or '0'} | {', '.join(c['missed']) or '0'} → "
                         f"{', '.join(k['missed']) or '0'} | {'pass' if c['gate'] else 'fail'} → "
                         f"{'pass' if k['gate'] else 'fail'} |")
        n = len(table)
        lines += ["", f"Gate passes: {sum(t['current']['gate'] for t in table)}/{n} at {policy.escalation_threshold}, "
                      f"{sum(t['calibrated']['gate'] for t in table)}/{n} at {best}."]
    return "\n".join(lines) + "\n", best


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("files", nargs="*", type=Path, help="saved run files (default: docs/calibration/*.json)")
    parser.add_argument("--threshold", type=float, default=None,
                        help="score the drafts at this threshold instead of the middle of the gap")
    parser.add_argument("--out", type=Path, default=None, help="also write the report to this Markdown file")
    args = parser.parse_args()
    paths = args.files or sorted(CAL_DIR.glob("*.json"))
    runs = load_runs(paths)
    if not runs:
        print("No saved runs with built-in results found.")
        return 1
    text, _ = report(runs, TriagePolicy.from_env(), args.threshold)
    print(text)
    if args.out:
        args.out.write_text(text, encoding="utf-8")
        print(f"Saved: {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
