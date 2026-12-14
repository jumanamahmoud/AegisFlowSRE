"""Severity-example drafts (scope "severity") and the gate's no-downgrade rule."""

from __future__ import annotations

import json

import pytest

from engine.calibration import (
    compare_question_sets,
    evaluate,
    gate_check,
    serious_downgrades,
    severity_wording_changed,
)
from engine.question_drafter import NOW_NOT_LATER, build_messages, draft_question_set, with_severity_examples
from engine.question_sets import BUILTIN, BUILTIN_SPEC, MAX_CRITERION, QuestionSet, QuestionSetValidationError
from engine.triage_policy import TriagePolicy
from tests.test_question_drafter import PROFILE, FakeLlm

EXAMPLES = {
    "Low": ["a single payment-service pod restarts and recovers"],
    "Moderate": ["receipts emailed 30 minutes late"],
    "High": ["card payments failing for 1 in 10 customers"],
    "Critical": ["no customer can pay at checkout"],
}


def answer(examples=None, **extra) -> str:
    return json.dumps({"severity_examples": examples or EXAMPLES, "rationale": "Payment path examples.", **extra})


class TestDrafting:
    def test_keeps_every_level_word_for_word_and_adds_the_examples(self):
        draft = draft_question_set(PROFILE, BUILTIN, llm=FakeLlm(answer()), scope="severity")
        levels = draft.spec["severity"]["levels"]
        for base, level, name in zip(BUILTIN_SPEC["severity"]["levels"], levels, EXAMPLES):
            assert level.startswith(base) and EXAMPLES[name][0] in level
        assert draft.spec["severity"]["instructions"].endswith(NOW_NOT_LATER.strip())
        # Nothing else changes.
        assert draft.spec["incident_category"] == BUILTIN_SPEC["incident_category"]
        assert draft.spec["needs_escalation"] == BUILTIN_SPEC["needs_escalation"]
        assert draft.scope == "severity"

    def test_only_the_examples_may_be_returned(self):
        llm = FakeLlm(answer(severity={"instructions": "x", "levels": []}), answer())
        draft = draft_question_set(PROFILE, BUILTIN, llm=llm, scope="severity")
        assert draft.attempts == 2
        assert "only severity_examples may be returned, not severity" in llm.calls[1][-1]["content"]

    def test_invented_services_in_examples_are_rejected(self):
        bad = {**EXAMPLES, "High": ["refunds-service down"]}
        llm = FakeLlm(answer(bad), answer())
        draft_question_set(PROFILE, BUILTIN, llm=llm, scope="severity")
        assert "refunds-service" in llm.calls[1][-1]["content"]

    def test_the_prompt_shows_only_the_severity_question(self):
        user = build_messages(PROFILE, BUILTIN, scope="severity")[1]["content"]
        assert BUILTIN_SPEC["severity"]["levels"][0] in user
        assert BUILTIN_SPEC["needs_escalation"]["instructions"] not in user

    @pytest.mark.parametrize("bad", [
        {k: v for k, v in EXAMPLES.items() if k != "Low"},
        {**EXAMPLES, "Low": []},
        {**EXAMPLES, "Low": "one example"},
        {**EXAMPLES, "Low": ["x" * 200]},
    ])
    def test_wrong_shapes_are_rejected(self, bad):
        with pytest.raises(QuestionSetValidationError):
            with_severity_examples(bad, BUILTIN)

    def test_examples_that_dont_fit_are_dropped_last_first(self):
        many = {**EXAMPLES, "Critical": ["c" * 85, "d" * 85, "e" * 85]}
        level = with_severity_examples(many, BUILTIN)["severity"]["levels"][3]
        assert len(level) <= MAX_CRITERION and "c" * 85 in level and "e" * 85 not in level

    def test_drafting_on_a_severity_draft_doesnt_repeat_the_sentence(self):
        first = QuestionSet(1, with_severity_examples(EXAMPLES, BUILTIN))
        again = with_severity_examples(EXAMPLES, first)["severity"]["instructions"]
        assert again.count(NOW_NOT_LATER.strip()) == 1


def _r(aid, expected, sev, esc=0.9):
    return {"id": aid, "service_id": "payment-service", "expected_category": "application",
            "expected_severity": expected, "incident_category": "application", "severity_score": sev,
            "escalation_noul": esc, "category_confidence": 0.9, "severity_confidence": 0.9}


class TestNoDowngradeRule:
    def test_counts_serious_alerts_rated_lower_than_baseline_and_their_label(self):
        base = [_r("a", 3, 3), _r("b", 2, 2), _r("c", 2, 1), _r("d", 1, 2), _r("e", 3, 3)]
        cand = [_r("a", 3, 2), _r("b", 2, 3), _r("c", 2, 1), _r("d", 1, 0), _r("e", 3, 3)]
        # a: Critical -> High, lower than baseline: counted. c: already low in both. d: not serious.
        assert serious_downgrades(cand, base) == ["a"]

    def test_gate_fails_on_downgrades(self):
        m = evaluate([_r("a", 3, 2)], TriagePolicy())
        gate = gate_check(m, m, ["a"])
        assert not gate["passed"] and "rated lower than with the version in use: a" in gate["failures"][0]
        assert gate_check(m, m, [])["passed"] and gate_check(m, m)["passed"]

    def test_only_applies_when_the_severity_wording_changed(self):
        severity_draft = with_severity_examples(EXAMPLES, BUILTIN)
        assert severity_wording_changed(severity_draft, BUILTIN_SPEC)
        category_only = {**BUILTIN_SPEC, "incident_category": {**BUILTIN_SPEC["incident_category"],
                                                               "instructions": "Which kind of fault is `alert`?"}}
        assert not severity_wording_changed(category_only, BUILTIN_SPEC)

    def test_compare_question_sets_applies_the_rule(self):
        samples = [{"id": "a", "service_id": "payment-service", "alert": "boom", "expected_category": "application",
                    "expected_severity": 3}]

        def classify(text, service_id, facts=None, question_set=None):
            sev = 3 if question_set.builtin else 2  # the draft talks Jev down a level
            return {k: v for k, v in _r("a", 3, sev).items() if k not in ("id", "service_id", "expected_category",
                                                                           "expected_severity")}

        draft = QuestionSet(1, with_severity_examples(EXAMPLES, BUILTIN))
        out = compare_question_sets(samples, draft, BUILTIN, TriagePolicy(), classify)
        assert not out["gate"]["passed"]
        assert any("rated lower" in f for f in out["gate"]["failures"])
        # The same answers when the severity wording didn't change are run-to-run noise: no failure.
        category_only = QuestionSet(2, {**BUILTIN_SPEC, "incident_category": {
            **BUILTIN_SPEC["incident_category"], "instructions": "Which kind of fault is `alert`?"}})
        out = compare_question_sets(samples, category_only, BUILTIN, TriagePolicy(), classify)
        assert out["candidate"]["metrics"]["severity_exact"] == 0  # it did rate it lower
        assert not any("rated lower" in f for f in out["gate"]["failures"])


def test_severity_batch_scores_each_arm_against_its_runs_builtin():
    from scripts.severity_batch import summarize

    report = {"runs": [{"run": 1, "arms": {
        "builtin": [_r("a", 3, 3), _r("b", 0, 2, esc=0.1)],
        "builtin_now": [_r("a", 3, 3), _r("b", 0, 1, esc=0.1)],
        "examples": [_r("a", 3, 2), _r("b", 0, 0, esc=0.1)],
    }}]}
    s = summarize(report, TriagePolicy())
    assert s["arms"]["builtin"]["exact"]["values"] == [1]
    assert s["arms"]["examples"]["exact"]["values"] == [1]
    assert s["arms"]["examples"]["downgrades"]["values"] == [1]  # a: Critical -> High
    assert s["arms"]["examples"]["gate_passes"] == 0 and s["arms"]["builtin_now"]["gate_passes"] == 1
    assert s["alerts_that_differ"]["a"] == {"expected": "Critical", "builtin": ["Critical"],
                                            "builtin_now": ["Critical"], "examples": ["High"]}
