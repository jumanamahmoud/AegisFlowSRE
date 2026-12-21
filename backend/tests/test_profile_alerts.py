"""Profile-matched test alerts (engine/profile_alerts.py) and gate explanations (engine/gate_explain.py)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from engine.gate_explain import ACTIONS, explain_gate
from engine.profile_alerts import (
    audit_alert,
    build_alert_set,
    derive_alerts,
    rubric_alerts,
    profile_facts,
    samples_for_calibration,
)
from engine.question_sets import BUILTIN_SPEC, CATEGORY_IDS
from engine.system_profile import attach_notes, parse_notes, parse_profile

ROOT = Path(__file__).resolve().parent.parent
STANDARD = json.loads((ROOT / "samples" / "calibration" / "alerts.json").read_text(encoding="utf-8"))["alerts"]
DEC3 = ROOT / "samples" / "profiles" / "shopfast-20261203.yaml"
DEC3_NOTES = ROOT / "samples" / "profiles" / "shopfast-20261203-notes.md"

SMALL = """
version: 1
system: {name: Shop}
services:
  - id: checkout-api
    tier: critical
    purpose: Takes orders.
    depends_on:
      - {target: payment-service}
      - {target: cart-db, kind: external, type: database, protocol: TCP}
    known_failure_modes: [cart-db deadlocks on hot rows, duplicate order retries]
  - id: payment-service
    tier: standard
    depends_on:
      - {target: card-gateway-api, kind: external, type: api}
    known_failure_modes: [unauthorized token replay]
  - id: mailer-worker
    tier: low
    known_failure_modes: [third-party SMTP rate limiting]
sample_alerts:
  - {service_id: mailer-worker, alert: Email queue at 900 messages, expected_category: application,
     expected_severity: 1}
"""


@pytest.fixture
def small():
    return parse_profile(SMALL, "p.yaml")[0]


@pytest.fixture
def dec3():
    profile, _ = parse_profile(DEC3.read_bytes(), DEC3.name)
    notes, _ = parse_notes(DEC3_NOTES.read_bytes(), DEC3_NOTES.name)
    return attach_notes(profile, notes)


class TestDerive:
    def test_every_alert_is_on_a_profile_service_with_valid_labels(self, small):
        ids = {s.id for s in small.services}
        for a in derive_alerts(small):
            assert a["service_id"] in ids
            assert a["expected_category"] in CATEGORY_IDS and a["expected_severity"] in (0, 1, 2, 3)
            assert a["source"] == "derived" and a["label_basis"]
            assert audit_alert(a, small)[0] == []

    def test_one_alert_per_failure_mode_with_rule_based_labels(self, small):
        alerts = {a["alert"].split(" for the last")[0]: a for a in derive_alerts(small)}
        deadlock = alerts["checkout-api: cart-db deadlocks on hot rows"]
        assert (deadlock["expected_category"], deadlock["expected_severity"]) == ("database", 2)  # critical → High
        retries = alerts["checkout-api: duplicate order retries"]
        assert retries["expected_category"] == "application"
        replay = alerts["payment-service: unauthorized token replay"]
        assert (replay["expected_category"], replay["expected_severity"]) == ("security", 2)  # raised for security
        smtp = alerts["mailer-worker: third-party SMTP rate limiting"]
        assert (smtp["expected_category"], smtp["expected_severity"]) == ("dependency", 1)

    def test_dependencies_the_failure_modes_miss_get_their_own_alert(self, small):
        texts = [a["alert"] for a in derive_alerts(small)]
        assert any("calls to payment-service" in t for t in texts)
        assert any("calls to card-gateway-api" in t for t in texts)
        assert not any("calls to cart-db" in t for t in texts)  # a failure mode already names it

    def test_outage_quiet_and_vague_alerts(self, small):
        alerts = derive_alerts(small)
        outage = [a for a in alerts if "100% of requests failing" in a["alert"]]
        assert [a["service_id"] for a in outage] == ["checkout-api"] and outage[0]["expected_severity"] == 3
        quiet = [a for a in alerts if a["expected_severity"] == 0]
        assert len(quiet) == 3 and all(a["expected_category"] == "infrastructure" for a in quiet)  # one per tier
        vague = [a for a in alerts if a["expected_category"] == "unknown"]
        assert len(vague) == 1 and vague[0]["service_id"] == "checkout-api"

    def test_ids_are_stable(self, small):
        assert [a["id"] for a in derive_alerts(small)] == [a["id"] for a in derive_alerts(small)]
        assert len({a["id"] for a in derive_alerts(small)}) == len(derive_alerts(small))


class TestAudit:
    def alert(self, **kw):
        return {"id": "x", "service_id": "checkout-api", "alert": "checkout-api errors at 30%",
                "expected_category": "application", "expected_severity": 2, **kw}

    def test_service_missing_from_the_profile(self, small):
        problems, _ = audit_alert(self.alert(service_id="order-service", alert="order-service down"), small)
        assert any("not in this profile" in p for p in problems)

    def test_names_a_system_the_profile_doesnt_have(self, small):
        problems, _ = audit_alert(self.alert(alert="orders-db replica lag 40s"), small)
        assert problems == ["names orders-db, which this profile doesn't have"]

    def test_names_a_system_the_service_isnt_connected_to(self, small):
        problems, _ = audit_alert(self.alert(service_id="mailer-worker", alert="cart-db deadlocks"), small)
        assert problems == ["names cart-db, which mailer-worker isn't connected to in the profile"]

    def test_cascades_two_hops_down_and_one_up_are_allowed(self, small):
        assert audit_alert(self.alert(alert="card-gateway-api 502s"), small)[0] == []  # via payment-service
        assert audit_alert(self.alert(service_id="payment-service", alert="checkout-api 504s"), small)[0] == []

    @pytest.mark.parametrize("field,value", [("expected_category", "network"), ("expected_severity", 4),
                                             ("expected_severity", True), ("alert", " ")])
    def test_invalid_labels(self, small, field, value):
        assert audit_alert(self.alert(**{field: value}), small)[0]

    def test_doubtful_labels_are_warnings(self, small):
        _, warnings = audit_alert(self.alert(service_id="mailer-worker", alert="mailer down after a deploy",
                                             expected_severity=3), small)
        assert warnings == ["a low-tier service labelled Critical"]
        _, warnings = audit_alert(self.alert(service_id="mailer-worker", alert="queue slow",
                                             expected_category="database", expected_severity=1), small)
        assert any("no database dependency" in w for w in warnings)
        _, warnings = audit_alert(self.alert(expected_category="security", expected_severity=1), small)
        assert warnings == ["a security alert labelled below High"]

    def test_labels_the_text_gives_no_reason_for_are_warnings(self, small):
        _, warnings = audit_alert(self.alert(alert="checkout-api requests slow"), small)
        assert any("doesn't say what caused it" in w for w in warnings)
        _, warnings = audit_alert(self.alert(alert="checkout-api crash loop after a deploy"), small)
        assert warnings == []

    def test_a_normal_reading_is_a_warning(self, small):
        _, warnings = audit_alert(self.alert(alert="checkout-api memory at 72% with no dropped requests",
                                             expected_category="infrastructure", expected_severity=0), small)
        assert any("normal reading" in w for w in warnings)
        _, warnings = audit_alert(self.alert(alert="checkout-api memory at 72% with no dropped requests",
                                             expected_category="unknown", expected_severity=0), small)
        assert warnings == []

    def test_labels_that_contradict_the_profile_are_warnings(self, dec3):
        alert = {"id": "x", "service_id": "payment-service", "expected_category": "infrastructure",
                 "expected_severity": 2, "alert": "redis-cache: evictions 4,000/s and memory at 99%."}
        _, warnings = audit_alert(alert, dec3)
        assert any("external cache" in w and "'dependency'" in w for w in warnings)
        assert any("payment-service doesn't use redis-cache" in w for w in warnings)


class TestBuildSet:
    def test_dec3_profile_keeps_only_standard_alerts_on_its_services(self, dec3):
        s = build_alert_set(dec3, STANDARD)
        kept = [a for a in s["alerts"] if a["source"] == "standard"]
        # auth-service: cal-08 (redis-cache) is filed under a service that uses it.
        assert {a["service_id"] for a in kept} <= {"payment-service", "fraud-service", "auth-service"}
        excluded = {e["id"]: e for e in s["excluded"] if e["source"] == "standard"}
        legacy_services = {"order-service", "checkout-service", "api-gateway", "notification-service"}
        assert {e["service_id"] for e in excluded.values()} == legacy_services
        assert all(any("not in this profile" in r for r in e["reasons"]) for e in excluded.values())
        left_out = {e["id"] for e in s["excluded"]}
        derived = [a for a in derive_alerts(dec3) if a["id"] not in left_out]
        assert s["counts"] == {"standard": len(kept), "derived": len(derived), "rubric": len(rubric_alerts(dec3)),
                               "profile": 9, "override": 0}
        profile_ids = {x.id for x in dec3.services}
        assert all(a["service_id"] in profile_ids for a in s["alerts"])
        assert set(s["services"]) == profile_ids  # every service is tested

    def test_every_known_failure_mode_is_tested_or_explained(self, dec3):
        s = build_alert_set(dec3, STANDARD)
        texts = " ".join(a["alert"] for a in s["alerts"])
        left_out = {e["alert"]: e["reasons"] for e in s["excluded"] if e["source"] == "derived"}
        for svc in dec3.services:
            for mode in svc.known_failure_modes:
                text = f"{svc.id}: {mode} for the last 10 minutes."
                assert text in texts or any(t.startswith(text) for t in left_out), mode

    def test_failure_modes_that_cant_be_labelled_or_repeat_a_sample_are_left_out(self, dec3):
        excluded = {e["id"]: e["reasons"][0] for e in build_alert_set(dec3, STANDARD)["excluded"]}
        # "card authorisations timing out": nothing in it says whose fault it is.
        assert "doesn't show the category" in excluded["gen-payment-service-01"]
        # "payment-db connection pool exhaustion" is profile-02.
        assert "same failure as profile-02" in excluded["gen-payment-service-03"]
        assert "doesn't show the category" in excluded["gen-notification-worker-01"]

    def test_a_person_can_label_a_failure_mode_left_out(self, dec3):
        s = build_alert_set(dec3, STANDARD, [{"id": "gen-payment-service-01", "expected_category": "dependency"}])
        by_id = {a["id"]: a for a in s["alerts"]}
        assert by_id["gen-payment-service-01"]["expected_category"] == "dependency"

    def test_standard_alert_about_an_external_system_follows_the_profile(self, dec3):
        by_id = {a["id"]: a for a in build_alert_set(dec3, STANDARD)["alerts"]}
        cal08 = by_id["cal-08"]  # redis-cache evictions; session lookups slow
        assert cal08["service_id"] == "auth-service" and cal08["expected_category"] == "dependency"
        assert len(cal08["warnings"]) == 2 and cal08["label_basis"]

    def test_quiet_alerts_name_a_minor_fault(self, dec3):
        quiet = [a for a in derive_alerts(dec3) if a["expected_severity"] == 0]
        assert quiet and all("host health check" in a["alert"] and a["expected_category"] == "infrastructure"
                             for a in quiet)
        assert all(not audit_alert(a, dec3)[1] for a in quiet)

    def test_without_standard_or_derived(self, small):
        s = build_alert_set(small, STANDARD, include_standard=False, include_derived=False,
                            include_rubric=False)
        assert [a["id"] for a in s["alerts"]] == ["profile-01"] and s["excluded"] == []

    def test_profile_samples_are_checked_too(self):
        bad = SMALL + "  - {service_id: ghost-service, alert: x, expected_category: unknown, expected_severity: 0}\n"
        s = build_alert_set(parse_profile(bad, "p.yaml")[0])
        assert [e["id"] for e in s["excluded"]] == ["profile-02"]

    def test_overrides_exclude_relabel_and_add(self, small):
        overrides = [
            {"id": "profile-01", "expected_severity": 2},
            {"id": "gen-checkout-api-01", "exclude": True},
            {"id": "mine-1", "service_id": "payment-service", "alert": "card-gateway-api 503 for all calls",
             "expected_category": "dependency", "expected_severity": 3},
            {"id": "mine-2", "service_id": "nope-service", "alert": "x", "expected_category": "unknown",
             "expected_severity": 0},
            {"id": "missing", "exclude": True},
            {"id": "bad id!", "exclude": True},
        ]
        s = build_alert_set(small, [], overrides)
        by_id = {a["id"]: a for a in s["alerts"]}
        assert by_id["profile-01"]["expected_severity"] == 2 and by_id["profile-01"]["source"] == "override"
        assert by_id["profile-01"]["overrides"] == "profile"
        assert "gen-checkout-api-01" not in by_id
        assert by_id["mine-1"]["source"] == "override"
        assert [e["id"] for e in s["excluded"]] == ["mine-2"]
        assert s["counts"]["override"] == 2
        assert any("no such alert" in n for n in s["overrides"]) and any("needs an id" in n for n in s["overrides"])

    def test_samples_for_calibration_keep_only_the_labels(self, small):
        samples = samples_for_calibration(build_alert_set(small))
        assert set(samples[0]) == {"id", "service_id", "alert", "expected_category", "expected_severity"}

    def test_facts_come_from_the_profile(self, dec3):
        facts = profile_facts(dec3)("payment-service")
        assert facts["tier"] == "critical"
        assert facts["depends_on"] == ["fraud-service (internal service)", "payment-db (external database)"]
        assert profile_facts(dec3)("order-service") is None


# ---------------------------------------------------------------------------
# Gate explanation
# ---------------------------------------------------------------------------


def result(i, sid, exp_cat, exp_sev, cat, sev, esc, conf=0.9):
    return {"id": i, "service_id": sid, "expected_category": exp_cat, "expected_severity": exp_sev,
            "incident_category": cat, "severity_score": sev, "escalation_noul": esc,
            "category_confidence": conf, "severity_confidence": 0.9}


POLICY = {"severity_threshold": 2, "escalation_threshold": 0.24, "min_category_confidence": 0.6,
          "min_severity_confidence": 0.6}


def calibration(cand, base, failures, missed=(), unknown=(), cat=(5, 5), failed=None):
    return {"policy": POLICY, "gate": {"passed": not failures, "failures": failures},
            "candidate": {"metrics": {"missed_serious": list(missed), "unknown_not_reviewed": list(unknown),
                                      "category_correct": cat[0]}},
            "baseline": {"metrics": {"category_correct": cat[1]}},
            "results": {"candidate": cand, "baseline": base}, "failed_samples": failed or {}}


class TestExplainGate:
    def test_threshold_boundary_and_wording_caused_miss(self):
        cand = [result("a", "payment-service", "database", 2, "database", 1, 0.19)]
        base = [result("a", "payment-service", "database", 2, "database", 1, 0.3)]
        out = explain_gate(calibration(cand, base, ["serious alerts would skip the AI analysis: a"], missed=["a"]),
                           alerts=[{"id": "a", "service_id": "payment-service", "alert": "pool at 98%",
                                    "source": "derived", "label_basis": "tier critical → High"}],
                           facts={"payment-service": {"tier": "critical"}}, profile_services={"payment-service"})
        assert out["passed"] is False
        (a,) = out["alerts"]
        assert a["kinds"] == ["missed_serious"] and a["alert"] == "pool at 98%"
        assert a["expected"] == {"category": "database", "severity": 2}
        assert a["candidate"]["run_ai"] is False and a["baseline"]["run_ai"] is True
        assert any(r.startswith("Threshold boundary: escalation 0.19 is just under 0.24") for r in a["reasons"])
        assert any("new wording caused the miss" in r for r in a["reasons"])
        assert any("derived automatically" in r for r in a["reasons"])
        assert ACTIONS["wording"] in a["actions"] and ACTIONS["relabel"] in a["actions"]
        assert a["facts"] == {"tier": "critical"}

    def test_ambiguous_alert_and_criteria_that_name_the_service(self):
        spec = json.loads(json.dumps(BUILTIN_SPEC))
        spec["incident_category"]["criteria"]["security"] = "fraud-service flags or blocks."
        cand = [result("v", "fraud-service", "unknown", 1, "security", 1, 0.1, conf=0.85)]
        out = explain_gate(calibration(cand, cand, ["'unknown' alerts would not be sent to review: v"],
                                       unknown=["v"]),
                           alerts=[{"id": "v", "service_id": "fraud-service", "alert": "numbers look off",
                                    "source": "profile"}],
                           facts={"fraud-service": {"tier": "critical"}}, candidate_spec=spec,
                           profile_services={"fraud-service"})
        reasons = out["alerts"][0]["reasons"]
        assert any("Ambiguous alert read with confidence: filed as security (confidence 0.85)" in r for r in reasons)
        assert any("criteria for security name fraud-service" in r for r in reasons)
        assert ACTIONS["alert_text"] in out["actions"]

    def test_unmatched_service_missing_context_and_no_answer(self):
        cand = [result("m", "order-service", "database", 3, "database", 1, 0.1)]
        out = explain_gate(calibration(cand, cand, ["x"], missed=["m"], failed={"n": "TimeoutError"}),
                           alerts=[{"id": "m", "service_id": "order-service", "alert": "orders-db lag",
                                    "source": "standard"}, {"id": "n", "service_id": "payment-service",
                                                            "alert": "y", "source": "profile"}],
                           facts={}, profile_services={"payment-service"})
        by_id = {a["id"]: a for a in out["alerts"]}
        assert [a["id"] for a in out["alerts"]] == ["n", "m"]  # no answer first
        assert any(r.startswith("Unmatched service: order-service") for r in by_id["m"]["reasons"])
        assert any("another example system" in r for r in by_id["m"]["reasons"])
        assert any(r.startswith("Missing service context") for r in by_id["n"]["reasons"])
        assert any("TimeoutError" in r for r in by_id["n"]["reasons"])
        assert ACTIONS["rerun"] in out["actions"] and ACTIONS["profile"] in out["actions"]

    def test_wrong_categories_below_the_floor(self):
        cand = [result("c", "payment-service", "database", 1, "application", 1, 0.1)]
        failure = "only 3 of 5 alerts were put in the right category; at least 4 (80%) are needed"
        out = explain_gate(calibration(cand, [], [failure], cat=(3, 5)), facts={"payment-service": {"tier": "critical"}})
        assert out["alerts"][0]["kinds"] == ["category_wrong"]
        assert out["alerts"][0]["reasons"][0] == "Wrong category: filed as application instead of database."
        assert out["alerts"][0]["baseline"] is None

    def test_passed_gate_has_nothing_to_explain(self):
        out = explain_gate(calibration([], [], []))
        assert out == {"passed": True, "failures": [], "alerts": [], "actions": []}


def test_samples_can_hold_out_their_own_failure_mode(dec3):
    s = build_alert_set(dec3, STANDARD)
    plain = samples_for_calibration(s)
    held = {x["id"]: x for x in samples_for_calibration(s, hold_out_modes=True)}
    assert all("hold_out_mode" not in x for x in plain)
    assert held["gen-fraud-service-01"]["hold_out_mode"] == "fraud-service model failing open on inference timeout"
    assert "hold_out_mode" not in held["profile-01"] and "hold_out_mode" not in held["cal-08"]
