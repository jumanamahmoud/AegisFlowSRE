"""
backend/scripts/compare_live_versions.py
========================================
How is a triage wording doing on REAL incidents, compared with another one?

Calibration (engine/calibration.py) tests a wording on labelled test alerts
before it is switched on. This script looks afterwards, at what happened in
the live system: every analysis records the wording version it used
(``question_set_version``), and people's reviews and corrections (FR-14,
FR-44) show where triage was right or wrong.

For each version it reports:
  * how many analyses, incidents and distinct alerts (by service and alert title)
  * AI usage: how often the AI analysis ran (cost)
  * review rate and reasons: how often triage was unsure
  * the category and severity mix
  * people's verdicts: reviews confirmed as right vs corrections, and what was
    corrected (category, severity, raised or lowered)
  * missed serious: a person rated it High or Critical but the AI was skipped
    (the safety check; the target is zero)
and, for alerts that both versions analysed, where they gave different answers.

Read-only: it never writes to the database. Analyses saved before versions
were recorded have no version; they used the built-in wording, so they count
as version 0 (shown as "0*" in the counts) unless --recorded-only is given.

Run from backend/:
    python -m scripts.compare_live_versions                       # 0 vs 1, everything
    python -m scripts.compare_live_versions --since 2026-12-07 --versions 0 1
    python -m scripts.compare_live_versions --service payment-service --per-alert
    python -m scripts.compare_live_versions --json ../docs/calibration/live-versions-<date>.json
"""

from __future__ import annotations

import argparse
import collections
import json
import statistics
import sys
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()

SEVERITY_RANK = {"Low": 0, "Moderate": 1, "High": 2, "Critical": 3}
SERIOUS = 2  # High or above
AI_SOURCES = ("llm", "fallback")
PAGE = 1000


# ---------------------------------------------------------------------------
# Reading (read-only)
# ---------------------------------------------------------------------------


def _all_rows(query_fn) -> list[dict]:
    """Every row of a query, page by page (the API returns at most 1000 at once)."""
    rows: list[dict] = []
    start = 0
    while True:
        batch = query_fn().range(start, start + PAGE - 1).execute().data
        rows.extend(batch)
        if len(batch) < PAGE:
            return rows
        start += PAGE


def load_live(sb, since: str | None = None, until: str | None = None, service: str | None = None) -> dict:
    """Analyses, their incidents and people's review/correction events."""

    def analyses():
        q = sb.table("incident_analyses").select(
            "id,incident_id,created_at,question_set_version,incident_category,severity,severity_score,"
            "escalation_noul,analysis_source,needs_review,review_reasons"
        )
        if since:
            q = q.gte("created_at", since)
        if until:
            q = q.lt("created_at", until)
        return q.order("created_at")

    rows = _all_rows(analyses)
    ids = sorted({r["incident_id"] for r in rows})
    incidents: dict[str, dict] = {}
    events: list[dict] = []
    for i in range(0, len(ids), 200):  # keep the URL short
        chunk = ids[i:i + 200]
        for inc in sb.table("incidents").select("*").in_("id", chunk).execute().data:
            incidents[inc["id"]] = inc
        events.extend(
            sb.table("audit_events").select("incident_id,event_type,actor,payload,occurred_at")
            .in_("incident_id", chunk).in_("event_type", ["triage.corrected", "triage.reviewed"])
            .execute().data
        )
    if service:
        incidents = {k: v for k, v in incidents.items() if v.get("service_id") == service}
        rows = [r for r in rows if r["incident_id"] in incidents]
        events = [e for e in events if e["incident_id"] in incidents]
    return {"analyses": rows, "incidents": incidents, "events": events}


# ---------------------------------------------------------------------------
# Comparing (pure: tested in tests/test_compare_live_versions.py)
# ---------------------------------------------------------------------------


def version_of(analysis: dict, recorded_only: bool = False) -> int | None:
    v = analysis.get("question_set_version")
    if v is None:
        return None if recorded_only else 0
    return int(v)


def alert_key(incident: dict) -> str:
    """What makes two incidents "the same alert": the service and the alert's
    first line. Not the intake fingerprint: test runs tag each send with a fresh
    id, so the same alert sent twice has two fingerprints."""
    first = (incident.get("alert") or "").strip().splitlines()[0:1]
    return f"{incident.get('service_id')}|{first[0].strip().lower() if first else ''}"


def _rank(severity: str | None) -> int | None:
    return SEVERITY_RANK.get(severity or "")


def _verdicts(analyses: list[dict], events: list[dict]) -> dict[str, dict]:
    """People's verdict on an analysis: the analysis an event judged is the
    incident's latest analysis before the event."""
    by_incident: dict[str, list[dict]] = collections.defaultdict(list)
    for a in analyses:
        by_incident[a["incident_id"]].append(a)
    for items in by_incident.values():
        items.sort(key=lambda a: a["created_at"])
    out: dict[str, dict] = {}
    for e in sorted(events, key=lambda e: e["occurred_at"]):
        judged = [a for a in by_incident.get(e["incident_id"], []) if a["created_at"] <= e["occurred_at"]]
        if not judged:
            continue
        a = judged[-1]
        if e["event_type"] == "triage.corrected":
            p = e.get("payload") or {}
            out[a["id"]] = {"kind": "corrected", "to": p.get("to") or {}, "from": p.get("from") or {},
                            "actor": e.get("actor")}
        elif a["id"] not in out:  # a correction outranks a plain "looks right"
            out[a["id"]] = {"kind": "confirmed", "actor": e.get("actor")}
    return out


@dataclass
class VersionStats:
    version: int
    analyses: int = 0
    unrecorded: int = 0
    incidents: int = 0
    alerts: int = 0
    ai_runs: int = 0
    reviews: int = 0
    review_reasons: collections.Counter = field(default_factory=collections.Counter)
    categories: collections.Counter = field(default_factory=collections.Counter)
    severities: collections.Counter = field(default_factory=collections.Counter)
    escalations: list = field(default_factory=list)
    confirmed: int = 0
    corrected: int = 0
    category_fixed: int = 0
    severity_raised: int = 0
    severity_lowered: int = 0
    corrections: list = field(default_factory=list)
    missed_serious: list = field(default_factory=list)

    def rate(self, n: int) -> str:
        return f"{n}/{self.analyses} ({100 * n / self.analyses:.0f}%)" if self.analyses else "0/0"

    def as_dict(self) -> dict:
        judged = self.confirmed + self.corrected
        return {
            "version": self.version, "analyses": self.analyses, "unrecorded_version": self.unrecorded,
            "incidents": self.incidents, "distinct_alerts": self.alerts,
            "ai_runs": self.ai_runs, "reviews": self.reviews,
            "review_reasons": dict(self.review_reasons), "categories": dict(self.categories),
            "severities": dict(self.severities),
            "median_escalation": round(statistics.median(self.escalations), 3) if self.escalations else None,
            "judged_by_people": judged, "confirmed": self.confirmed, "corrected": self.corrected,
            "agreement": round(self.confirmed / judged, 3) if judged else None,
            "category_corrected": self.category_fixed,
            "severity_raised": self.severity_raised, "severity_lowered": self.severity_lowered,
            "missed_serious": self.missed_serious, "corrections": self.corrections,
        }


def compare(data: dict, versions: list[int], recorded_only: bool = False) -> dict:
    analyses = [a for a in data["analyses"] if a["incident_id"] in data["incidents"]]
    verdicts = _verdicts(analyses, data["events"])
    stats = {v: VersionStats(v) for v in versions}
    incidents_by_version: dict[int, set] = collections.defaultdict(set)
    alerts_by_version: dict[int, set] = collections.defaultdict(set)
    # For alerts both versions saw: that alert's first answer under each version.
    first_answer: dict[str, dict[int, dict]] = collections.defaultdict(dict)

    for a in analyses:
        v = version_of(a, recorded_only)
        if v not in stats:
            continue
        s = stats[v]
        inc = data["incidents"][a["incident_id"]]
        key = alert_key(inc)
        s.analyses += 1
        s.unrecorded += a.get("question_set_version") is None
        incidents_by_version[v].add(a["incident_id"])
        alerts_by_version[v].add(key)
        first_answer[key].setdefault(v, {**a, "service_id": inc.get("service_id"),
                                         "title": (inc.get("alert") or "").splitlines()[0][:80] if inc.get("alert") else ""})
        ai = a.get("analysis_source") in AI_SOURCES
        s.ai_runs += ai
        if a.get("needs_review"):
            s.reviews += 1
            s.review_reasons.update(a.get("review_reasons") or [])
        s.categories[a.get("incident_category")] += 1
        s.severities[a.get("severity")] += 1
        if a.get("escalation_noul") is not None:
            s.escalations.append(float(a["escalation_noul"]))

        verdict = verdicts.get(a["id"])
        if verdict and verdict["kind"] == "confirmed":
            s.confirmed += 1
        elif verdict:
            s.corrected += 1
            to = verdict["to"]
            said_cat, said_sev = a.get("incident_category"), a.get("severity")
            cat = to.get("category") or said_cat
            sev = to.get("severity") or said_sev
            if cat != said_cat:
                s.category_fixed += 1
            before, after = _rank(said_sev), _rank(sev)
            if before is not None and after is not None:
                s.severity_raised += after > before
                s.severity_lowered += after < before
            s.corrections.append({"incident_id": a["incident_id"], "service_id": inc.get("service_id"),
                                  "triage": [said_cat, said_sev], "person": [cat, sev], "by": verdict["actor"]})
            if not ai and (after or 0) >= SERIOUS:
                s.missed_serious.append({"incident_id": a["incident_id"], "service_id": inc.get("service_id"),
                                         "triage_severity": said_sev, "person_severity": sev})

    for v, s in stats.items():
        s.incidents = len(incidents_by_version[v])
        s.alerts = len(alerts_by_version[v])

    both = []
    if len(versions) == 2:
        a_v, b_v = versions
        for key, answers in first_answer.items():
            if a_v in answers and b_v in answers:
                a, b = answers[a_v], answers[b_v]
                both.append({
                    "alert": key, "service_id": a["service_id"], "title": a["title"],
                    "category": [a.get("incident_category"), b.get("incident_category")],
                    "severity": [a.get("severity"), b.get("severity")],
                    "ai": [a.get("analysis_source") in AI_SOURCES, b.get("analysis_source") in AI_SOURCES],
                    "review": [bool(a.get("needs_review")), bool(b.get("needs_review"))],
                })
    return {"versions": {v: s.as_dict() for v, s in stats.items()}, "shared_alerts": both}


# ---------------------------------------------------------------------------
# Report
# ---------------------------------------------------------------------------


def _mix(counter: dict) -> str:
    total = sum(counter.values()) or 1
    return ", ".join(f"{k or 'none'} {n} ({100 * n / total:.0f}%)"
                     for k, n in sorted(counter.items(), key=lambda kv: (-kv[1], str(kv[0]))))


def report(result: dict, per_alert: bool = False) -> str:
    lines: list[str] = []
    for v, s in result["versions"].items():
        n = s["analyses"]
        label = f"Version {v}" + (" (built-in)" if v == 0 else "")
        lines.append(f"\n{label}")
        lines.append("-" * len(label))
        if not n:
            lines.append("  No analyses yet.")
            continue
        pct = lambda k: f"{k}/{n} ({100 * k / n:.0f}%)"  # noqa: E731
        unrec = f", {s['unrecorded_version']} from before versions were recorded" if s["unrecorded_version"] else ""
        lines.append(f"  Analyses        {n} on {s['incidents']} incidents, {s['distinct_alerts']} distinct alerts{unrec}")
        lines.append(f"  AI ran          {pct(s['ai_runs'])}")
        lines.append(f"  Sent for review {pct(s['reviews'])}" + (f": {_mix(s['review_reasons'])}" if s["review_reasons"] else ""))
        lines.append(f"  Categories      {_mix(s['categories'])}")
        lines.append(f"  Severities      {_mix(s['severities'])}")
        if s["median_escalation"] is not None:
            lines.append(f"  Escalation      median {s['median_escalation']:.2f}")
        judged = s["judged_by_people"]
        if judged:
            lines.append(f"  People's verdict {judged} judged: {s['confirmed']} confirmed right, {s['corrected']} corrected"
                         f" (agreement {100 * s['agreement']:.0f}%)")
            lines.append(f"                  category changed {s['category_corrected']}, severity raised "
                         f"{s['severity_raised']}, lowered {s['severity_lowered']}")
        else:
            lines.append("  People's verdict none yet (no reviews or corrections on these analyses)")
        missed = s["missed_serious"]
        lines.append(f"  Missed serious  {len(missed)}" + ("" if not missed else ": " + ", ".join(
            f"{m['service_id']} ({m['triage_severity']} -> {m['person_severity']})" for m in missed)))
        if per_alert and s["corrections"]:
            lines.append("  Corrections:")
            for c in s["corrections"]:
                lines.append(f"    {c['service_id']}: triage {c['triage'][0]}/{c['triage'][1]} -> "
                             f"person {c['person'][0]}/{c['person'][1]} ({c['by']})")

    both = result["shared_alerts"]
    if both:
        a_v, b_v = list(result["versions"])
        same_cat = sum(x["category"][0] == x["category"][1] for x in both)
        same_sev = sum(x["severity"][0] == x["severity"][1] for x in both)
        lines.append(f"\nSame alert, both versions: {len(both)} alerts")
        lines.append(f"  same category {same_cat}/{len(both)}, same severity {same_sev}/{len(both)}")
        diffs = [x for x in both if x["category"][0] != x["category"][1] or x["severity"][0] != x["severity"][1]]
        for x in diffs if per_alert else diffs[:10]:
            lines.append(f"  {x['service_id']}: {x['title']!r}\n"
                         f"      v{a_v} {x['category'][0]}/{x['severity'][0]}  ->  v{b_v} {x['category'][1]}/{x['severity'][1]}")
        if not per_alert and len(diffs) > 10:
            lines.append(f"  ... and {len(diffs) - 10} more (--per-alert lists them all)")
    elif len(result["versions"]) == 2:
        lines.append("\nNo alert has been analysed by both versions yet.")

    lines.append(
        "\nRead with care: live incidents are not a controlled test. Compare similar periods and alerts, "
        "and expect differences of 1-2 alerts between identical runs (docs/tailored-triage.md)."
    )
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--versions", type=int, nargs="+", default=[0, 1], help="versions to compare (default 0 1)")
    parser.add_argument("--since", help="only analyses from this time, e.g. 2026-12-07 or 2026-12-07T15:00:00Z")
    parser.add_argument("--until", help="only analyses before this time")
    parser.add_argument("--service", help="only this service")
    parser.add_argument("--recorded-only", action="store_true",
                        help="leave out analyses saved before versions were recorded")
    parser.add_argument("--per-alert", action="store_true", help="list every correction and every differing alert")
    parser.add_argument("--json", type=Path, help="also save the numbers to this file")
    args = parser.parse_args()

    from database.supabase_client import get_supabase

    data = load_live(get_supabase(), since=args.since, until=args.until, service=args.service)
    result = compare(data, args.versions, recorded_only=args.recorded_only)
    window = f"{args.since or 'the start'} to {args.until or 'now'}" + (f", {args.service}" if args.service else "")
    print(f"Live triage by wording version ({window})")
    print(report(result, per_alert=args.per_alert))
    if args.json:
        args.json.parent.mkdir(parents=True, exist_ok=True)
        payload = {"generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                   "filters": {k: getattr(args, k) for k in ("versions", "since", "until", "service", "recorded_only")},
                   **result}
        args.json.write_text(json.dumps(payload, indent=2, default=str), encoding="utf-8")
        print(f"\nSaved {args.json}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
