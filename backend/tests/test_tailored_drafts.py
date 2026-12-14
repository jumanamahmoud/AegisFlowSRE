"""Tailored drafts (scope "tailored"): the AI rewords the category question and
names this system's kinds of work in the fixed severity rubric; the test
alerts on the level boundaries are labelled by the same rubric."""

from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest

from engine.calibration import severity_wording_changed
from engine.profile_alerts import build_alert_set, rubric_alerts
from engine.question_drafter import NOW_NOT_LATER, build_messages, draft_question_set, with_rubric_levels
from engine.question_sets import BUILTIN, BUILTIN_SPEC, LEVEL_NAMES, MAX_CRITERION, QuestionSetValidationError
from engine.severity_rubric import GENERIC_TERMS, LEVEL_TEMPLATES, MAX_TERM, RULES, check_terms, rubric_levels
from engine.system_profile import attach_notes, parse_notes, parse_profile
from tests.test_question_drafter import PROFILE, FakeLlm

PROFILES = Path(__file__).resolve().parents[1] / "samples" / "profiles"
TERMS = {"core": "card payments or checkouts", "background": "order emails, SMS receipts",
         "protection": "fraud checks or sign-in"}


def category() -> dict:
    cat = copy.deepcopy(BUILTIN_SPEC["incident_category"])
    cat["criteria"]["database"] = "e.g. payment-db connection pool exhausted."
    return cat


def answer(terms=None, **extra) -> str:
    return json.dumps({"incident_category": category(), "severity_terms": terms or TERMS,
                       "rationale": "Payment words.", **extra})


def load(name: str):
    profile, _ = parse_profile((PROFILES / f"{name}.yaml").read_bytes(), f"{name}.yaml")
    notes, _ = parse_notes((PROFILES / f"{name}-notes.md").read_bytes(), "notes.md")
    return attach_notes(profile, notes)


class TestRubric:
    def test_generic_levels_fit_and_keep_the_level_order(self):
        levels = rubric_levels()
        assert [lv.split(" – ")[0] for lv in levels] == list(LEVEL_NAMES)
        assert all(len(lv) <= MAX_CRITERION for lv in levels)
        assert GENERIC_TERMS["core"] in levels[3] and GENERIC_TERMS["background"] in levels[1]

    def test_the_longest_terms_still_fit(self):
        longest = {k: "x" * MAX_TERM for k in GENERIC_TERMS}
        assert all(len(lv) <= MAX_CRITERION for lv in rubric_levels(longest))

    @pytest.mark.parametrize("terms, message", [
        ({**TERMS, "core": "20% of payments"}, "no numbers"),
        ({**TERMS, "core": "payment-service calls"}, "not services"),
        ({**TERMS, "core": "x" * (MAX_TERM + 1)}, f"longer than {MAX_TERM}"),
        ({**TERMS, "core": ""}, "non-empty"),
        ({k: v for k, v in TERMS.items() if k != "protection"}, "exactly the keys"),
        ({**TERMS, "protection": "checks: off"}, "no numbers"),
    ])
    def test_bad_terms_are_rejected(self, terms, message):
        with pytest.raises(QuestionSetValidationError) as exc:
            check_terms(terms)
        assert message in str(exc.value)

    def test_the_rules_follow_the_templates(self):
        # Every rule's level is the level whose template draws that boundary.
        words = {"recovered-blip": "already recovered", "planned-event": "planned", "background-failing":
                 "delayed or failing", "errors-above-normal": "somewhat above normal", "core-partial":
                 "smaller or unstated share", "protection-attacked": "under active attack", "core-large":
                 "a fifth or more", "protection-off": "switched off", "runs-out-minutes": "within minutes"}
        for rule, phrase in words.items():
            assert phrase in LEVEL_TEMPLATES[RULES[rule][0]], rule


class TestDrafting:
    def test_fills_the_rubric_and_rewords_the_category(self):
        draft = draft_question_set(PROFILE, BUILTIN, llm=FakeLlm(answer()), scope="tailored")
        assert draft.spec["severity"]["levels"] == rubric_levels(TERMS)
        assert draft.spec["severity"]["instructions"].endswith(NOW_NOT_LATER.strip())
        assert draft.spec["incident_category"]["criteria"]["database"].startswith("e.g. payment-db")
        assert draft.spec["needs_escalation"] == BUILTIN_SPEC["needs_escalation"]
        assert draft.scope == "tailored"
        assert severity_wording_changed(draft.spec, BUILTIN_SPEC)  # the gate's no-downgrade rule applies

    def test_unknown_is_kept_word_for_word(self):
        cat = category()
        cat["criteria"]["unknown"] = "Cannot be determined, or impact is low."
        llm = FakeLlm(json.dumps({"incident_category": cat, "severity_terms": TERMS}))
        draft = draft_question_set(PROFILE, BUILTIN, llm=llm, scope="tailored")
        assert draft.spec["incident_category"]["criteria"]["unknown"] == \
            BUILTIN_SPEC["incident_category"]["criteria"]["unknown"]

    def test_level_texts_may_not_be_returned(self):
        llm = FakeLlm(answer(severity={"instructions": "x", "levels": []}), answer())
        draft = draft_question_set(PROFILE, BUILTIN, llm=llm, scope="tailored")
        assert draft.attempts == 2
        assert "only incident_category and severity_terms" in llm.calls[1][-1]["content"]

    def test_numbers_in_terms_get_a_second_try(self):
        llm = FakeLlm(answer({**TERMS, "core": "over 20% of payments"}), answer())
        draft = draft_question_set(PROFILE, BUILTIN, llm=llm, scope="tailored")
        assert draft.attempts == 2 and "no numbers" in llm.calls[1][-1]["content"]

    def test_invented_services_in_the_category_are_rejected(self):
        cat = category()
        cat["criteria"]["dependency"] = "e.g. refunds-service failing."
        llm = FakeLlm(json.dumps({"incident_category": cat, "severity_terms": TERMS}), answer())
        draft_question_set(PROFILE, BUILTIN, llm=llm, scope="tailored")
        assert "refunds-service" in llm.calls[1][-1]["content"]

    def test_the_prompt_shows_the_skeleton_not_the_escalation_question(self):
        system, user = (m["content"] for m in build_messages(PROFILE, BUILTIN, scope="tailored"))
        assert LEVEL_TEMPLATES[3] in system and "<untrusted_profile>" in user
        assert BUILTIN_SPEC["needs_escalation"]["instructions"] not in system + user

    def test_generic_rubric_without_an_ai(self):
        spec = with_rubric_levels(None, BUILTIN)
        assert spec["severity"]["levels"] == rubric_levels()
        assert spec["incident_category"] == BUILTIN_SPEC["incident_category"]


class TestBoundaryAlerts:
    @pytest.mark.parametrize("name, guard", [("shopfast-20261203", "fraud-service"),
                                             ("parcelroute-20261208", "driver-auth")])
    def test_every_rule_is_tested_on_both_sample_systems(self, name, guard):
        profile = load(name)
        alerts = rubric_alerts(profile)
        assert {a["rubric_rule"] for a in alerts} == set(RULES)
        for a in alerts:
            assert a["expected_severity"] == RULES[a["rubric_rule"]][0]
            assert a["source"] == "rubric" and "severity rubric" in a["label_basis"]
        assert {a["service_id"] for a in alerts if a["rubric_rule"].startswith("protection")} == {guard}
        built = build_alert_set(profile)
        kept = [a for a in built["alerts"] if a["source"] == "rubric"]
        assert len(kept) == len(alerts) and not any(a["warnings"] for a in kept)
        assert built["counts"]["rubric"] == len(alerts)

    def test_only_the_kinds_of_service_a_system_has(self):
        profile, _ = parse_profile("""
version: 1
system: {name: Tiny}
services:
  - id: report-worker
    tier: low
    purpose: Builds weekly reports.
""")
        assert [a["rubric_rule"] for a in rubric_alerts(profile)] == ["background-failing"]

    def test_can_be_left_out(self):
        assert build_alert_set(load("parcelroute-20261208"), include_rubric=False)["counts"]["rubric"] == 0


def test_the_draft_endpoint_takes_the_tailored_scope():
    from routers.triage_setup import DraftRequest

    assert DraftRequest(profile_id="p", scope="tailored").scope == "tailored"


class TestRubricScope:
    """scope "rubric", the default for drafts from an upload: the AI only rewords the category question."""

    def test_ai_category_with_the_generic_rubric(self):
        llm = FakeLlm(json.dumps({"incident_category": category(), "rationale": "Payment words."}))
        draft = draft_question_set(PROFILE, BUILTIN, llm=llm, scope="rubric")
        assert draft.spec["severity"]["levels"] == rubric_levels()
        assert draft.spec["severity"]["instructions"].endswith(NOW_NOT_LATER.strip())
        assert draft.spec["incident_category"]["criteria"]["database"].startswith("e.g. payment-db")
        assert draft.spec["needs_escalation"] == BUILTIN_SPEC["needs_escalation"]
        assert severity_wording_changed(draft.spec, BUILTIN_SPEC)

    def test_the_ai_is_not_asked_about_severity(self):
        system, user = (m["content"] for m in build_messages(PROFILE, BUILTIN, scope="rubric"))
        assert "severity_terms" not in system and LEVEL_TEMPLATES[0] not in system + user

    def test_severity_terms_may_not_be_returned(self):
        llm = FakeLlm(answer(), json.dumps({"incident_category": category()}))
        draft = draft_question_set(PROFILE, BUILTIN, llm=llm, scope="rubric")
        assert draft.attempts == 2 and "severity_terms" in llm.calls[1][-1]["content"]

    def test_it_is_the_endpoint_default(self):
        from routers.triage_setup import DraftRequest

        assert DraftRequest(profile_id="p").scope == "rubric"
