"""The live version comparison (scripts/compare_live_versions.py), without a database."""

from __future__ import annotations

from scripts.compare_live_versions import alert_key, compare, report, version_of


def _a(aid, inc, at, version, cat="database", sev="Moderate", source="skipped", review=False, reasons=None, esc=0.1):
    return {"id": aid, "incident_id": inc, "created_at": at, "question_set_version": version,
            "incident_category": cat, "severity": sev, "analysis_source": source,
            "needs_review": review, "review_reasons": reasons or [], "escalation_noul": esc}


def _inc(iid, service="payment-service", alert="DB pool exhausted\nmore", fingerprint=None):
    return {"id": iid, "service_id": service, "alert": alert, "fingerprint": fingerprint}


def _ev(inc, at, kind, to=None):
    payload = {"to": to or {}, "from": {}} if kind == "triage.corrected" else {}
    return {"incident_id": inc, "event_type": kind, "actor": "ana", "payload": payload, "occurred_at": at}


def test_unrecorded_versions_count_as_builtin_unless_recorded_only():
    assert version_of({"question_set_version": None}) == 0
    assert version_of({"question_set_version": None}, recorded_only=True) is None
    assert version_of({"question_set_version": 1}) == 1


def test_alert_key_is_the_service_and_first_line_whatever_the_fingerprint():
    assert alert_key(_inc("i", fingerprint="run-1")) == alert_key(_inc("j", fingerprint="run-2"))
    assert alert_key(_inc("i", alert="  DB Pool Exhausted \nx")) == "payment-service|db pool exhausted"
    assert alert_key(_inc("i", alert=None)) == "payment-service|"


def test_counts_rates_and_people_verdicts_per_version():
    data = {
        "incidents": {"i1": _inc("i1"), "i2": _inc("i2", service="order-service", alert="Timeouts"),
                      "i3": _inc("i3", alert="Disk full")},
        "analyses": [
            _a("a1", "i1", "2026-12-07T10:00", None, source="llm", review=True, reasons=["low_confidence"]),
            _a("a2", "i2", "2026-12-07T10:05", 0, cat="network", sev="Low"),
            _a("b1", "i3", "2026-12-07T11:00", 1, sev="Low"),
            _a("x9", "i3", "2026-12-07T11:30", 2),  # a version not asked for
        ],
        "events": [
            _ev("i1", "2026-12-07T10:30", "triage.reviewed"),
            # Judges b1 (the latest analysis before it), raising Low to Critical while the AI was skipped.
            _ev("i3", "2026-12-07T11:10", "triage.corrected", {"severity": "Critical"}),
        ],
    }
    out = compare(data, [0, 1])["versions"]
    v0, v1 = out[0], out[1]
    assert (v0["analyses"], v0["unrecorded_version"], v0["incidents"], v0["distinct_alerts"]) == (2, 1, 2, 2)
    assert (v0["ai_runs"], v0["reviews"], v0["review_reasons"]) == (1, 1, {"low_confidence": 1})
    assert (v0["confirmed"], v0["corrected"], v0["agreement"]) == (1, 0, 1.0)
    assert v1["analyses"] == 1 and v1["corrected"] == 1 and v1["agreement"] == 0.0
    assert (v1["severity_raised"], v1["severity_lowered"], v1["category_corrected"]) == (1, 0, 0)
    assert v1["missed_serious"] == [{"incident_id": "i3", "service_id": "payment-service",
                                     "triage_severity": "Low", "person_severity": "Critical"}]
    assert 2 not in out


def test_a_correction_outranks_an_earlier_confirmation_and_events_before_any_analysis_are_ignored():
    data = {
        "incidents": {"i1": _inc("i1")},
        "analyses": [_a("a1", "i1", "2026-12-07T10:00", 1, source="llm")],
        "events": [
            _ev("i1", "2026-12-07T09:00", "triage.corrected", {"category": "network"}),  # before the analysis
            _ev("i1", "2026-12-07T10:10", "triage.reviewed"),
            _ev("i1", "2026-12-07T10:20", "triage.corrected", {"category": "network", "severity": "High"}),
        ],
    }
    v1 = compare(data, [0, 1])["versions"][1]
    assert (v1["confirmed"], v1["corrected"], v1["category_corrected"]) == (0, 1, 1)
    assert v1["missed_serious"] == []  # the AI ran


def test_shared_alerts_compare_each_versions_first_answer():
    data = {
        "incidents": {"i1": _inc("i1"), "i2": _inc("i2"), "i3": _inc("i3", alert="Only v0")},
        "analyses": [
            _a("a1", "i1", "2026-12-07T10:00", 0, sev="Moderate"),
            _a("a2", "i3", "2026-12-07T10:01", 0),
            _a("b1", "i2", "2026-12-07T11:00", 1, sev="High", source="llm"),
            _a("b2", "i2", "2026-12-07T11:05", 1, sev="Low"),  # a later re-analysis; the first counts
        ],
        "events": [],
    }
    result = compare(data, [0, 1])
    assert result["shared_alerts"] == [{
        "alert": "payment-service|db pool exhausted", "service_id": "payment-service", "title": "DB pool exhausted",
        "category": ["database", "database"], "severity": ["Moderate", "High"],
        "ai": [False, True], "review": [False, False],
    }]
    text = report(result)
    assert "Same alert, both versions: 1 alerts" in text
    assert "v0 database/Moderate  ->  v1 database/High" in text


def test_report_handles_a_version_with_no_analyses_yet():
    data = {"incidents": {"i1": _inc("i1")}, "analyses": [_a("a1", "i1", "2026-12-07T10:00", None)], "events": []}
    text = report(compare(data, [0, 1]))
    assert "Version 1\n---------\n  No analyses yet." in text
    assert "1 from before versions were recorded" in text
    assert "No alert has been analysed by both versions yet." in text
    # With --recorded-only the unrecorded analysis drops out entirely.
    assert compare(data, [0, 1], recorded_only=True)["versions"][0]["analyses"] == 0
