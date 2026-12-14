"""Which service facts Jev gets (AEGIS_JEV_FACTS)."""

from __future__ import annotations

from unittest.mock import MagicMock

import pytest

import engine.jev_check as jev_mod
from engine.service_facts import facts_for_jev, jev_fact_mode
from tests.test_pipeline import _make_jev_response

FACTS = {"tier": "critical", "purpose": "Authorises card payments.",
         "depends_on": ["payment-db (external database)"], "known_failure_modes": ["pool exhausted"]}


@pytest.mark.parametrize("mode, expected", [
    ("full", FACTS),
    ("identity", {"tier": "critical", "purpose": "Authorises card payments."}),
    ("none", None),
])
def test_modes(mode, expected):
    assert facts_for_jev(FACTS, mode) == expected


def test_identity_with_nothing_to_keep_is_none():
    assert facts_for_jev({"depends_on": ["x"]}, "identity") is None
    assert facts_for_jev(None, "full") is None


def test_mode_comes_from_the_environment_and_falls_back_to_full(monkeypatch):
    monkeypatch.setenv("AEGIS_JEV_FACTS", "Identity")
    assert jev_fact_mode() == "identity"
    monkeypatch.setenv("AEGIS_JEV_FACTS", "typo")
    assert jev_fact_mode() == "full"
    monkeypatch.delenv("AEGIS_JEV_FACTS")
    assert jev_fact_mode() == "full"


def test_classify_sends_jev_only_the_chosen_facts(monkeypatch):
    client = MagicMock()
    client.system_one.return_value = _make_jev_response(category="database", severity_score=2.0, noul=0.5)
    monkeypatch.setattr(jev_mod, "get_jev_client", lambda: client)
    monkeypatch.setenv("AEGIS_JEV_FACTS", "identity")
    jev_mod.classify("pool exhausted", "payment-service", facts=FACTS)
    assert client.system_one.call_args.kwargs["state"]["system"] == {
        "tier": "critical", "purpose": "Authorises card payments.", "name": "payment-service"}
    # An explicit mode wins over the environment (experiments compare modes in one run).
    jev_mod.classify("pool exhausted", "payment-service", facts=FACTS, fact_mode="full")
    assert client.system_one.call_args.kwargs["state"]["system"]["depends_on"] == FACTS["depends_on"]


def test_facts_batch_summary_compares_modes_alert_by_alert():
    from engine.triage_policy import TriagePolicy
    from scripts.facts_batch import summarize

    def r(aid, cat, sev):
        return {"id": aid, "service_id": "payment-service", "expected_category": "database", "expected_severity": 2,
                "incident_category": cat, "severity_score": sev, "escalation_noul": 0.9,
                "category_confidence": 0.9, "severity_confidence": 0.9}

    report = {"modes": ["full", "identity"], "runs": [
        {"run": 1, "modes": {"full": [r("a", "dependency", 1), r("b", "database", 2)],
                             "identity": [r("a", "database", 2), r("b", "database", 2)]}}]}
    s = summarize(report, TriagePolicy())
    assert s["modes"]["full"]["category_correct"]["values"] == [1]
    assert s["modes"]["identity"]["exact"]["values"] == [2]
    assert list(s["alerts_that_differ"]) == ["a"]
    assert s["alerts_that_differ"]["a"]["full"] == "dependency/Moderate"


def test_wording_batch_loads_a_file_and_counts_downgrades_against_the_first(tmp_path):
    import json

    from engine.question_sets import BUILTIN_SPEC
    from scripts.wording_batch import downgrades, load_wording

    f = tmp_path / "w.json"
    f.write_text(json.dumps({"questions": BUILTIN_SPEC}), encoding="utf-8")
    assert load_wording(f"x={f}")["questions"]["severity"] == BUILTIN_SPEC["severity"]

    def r(aid, sev):
        return {"id": aid, "expected_severity": 3, "severity_score": sev}

    report = {"modes": ["ref", "new"], "runs": [{"modes": {"ref": [r("a", 3)], "new": [r("a", 2)]}}]}
    assert downgrades(report) == {"new": [["a"]]}
