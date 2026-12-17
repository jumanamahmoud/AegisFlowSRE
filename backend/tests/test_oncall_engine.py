"""Who is on call: rotations, handovers, cover and daylight saving (FR-20)."""

from __future__ import annotations

from datetime import datetime, timezone

from engine.oncall import handover, rotation_member, shifts, valid_zone, who_is_on_call, zone

SCHEDULE = {"id": "s1", "time_zone": "Europe/London", "starts_on": "2026-12-07", "handover_time": "09:00",
            "members": ["ana", "ben", "cy"]}


def utc(*args) -> datetime:
    return datetime(*args, tzinfo=timezone.utc)


def test_one_person_a_week_in_turn():
    assert rotation_member(SCHEDULE, utc(2026, 12, 7, 8, 59)) is None  # before the first handover
    assert rotation_member(SCHEDULE, utc(2026, 12, 7, 9, 0)) == "ana"
    assert rotation_member(SCHEDULE, utc(2026, 12, 14, 8, 59)) == "ana"
    assert rotation_member(SCHEDULE, utc(2026, 12, 14, 9, 0)) == "ben"
    assert rotation_member(SCHEDULE, utc(2026, 12, 21, 9, 0)) == "cy"
    assert rotation_member(SCHEDULE, utc(2026, 12, 28, 9, 0)) == "ana"


def test_handover_keeps_its_local_time_across_daylight_saving():
    # London moves to BST on 29 Mar 2027: the 09:00 handover is then 08:00 UTC.
    s = {**SCHEDULE, "starts_on": "2027-03-22"}
    assert handover(s, 0) == utc(2027, 3, 22, 9, 0)
    assert handover(s, 1) == utc(2027, 3, 29, 8, 0)
    assert rotation_member(s, utc(2027, 3, 29, 8, 30)) == "ben"


def test_a_schedule_in_another_zone():
    s = {**SCHEDULE, "time_zone": "America/New_York"}  # 09:00 EST = 14:00 UTC
    assert rotation_member(s, utc(2026, 12, 7, 13, 59)) is None
    assert rotation_member(s, utc(2026, 12, 7, 14, 0)) == "ana"


def test_nobody_without_members():
    assert rotation_member({**SCHEDULE, "members": []}, utc(2026, 12, 10)) is None
    assert who_is_on_call({**SCHEDULE, "members": []}, [], utc(2026, 12, 10))["user_id"] is None


def test_cover_beats_the_rotation_and_the_latest_cover_wins():
    covers = [
        {"id": "o1", "user_id": "dee", "starts_at": "2026-12-09T00:00:00+00:00",
         "ends_at": "2026-12-11T00:00:00+00:00", "created_at": "2026-12-01T00:00:00+00:00"},
        {"id": "o2", "user_id": "eve", "starts_at": "2026-12-10T00:00:00+00:00",
         "ends_at": "2026-12-10T12:00:00+00:00", "created_at": "2026-12-02T00:00:00+00:00"},
    ]
    now = who_is_on_call(SCHEDULE, covers, utc(2026, 12, 9, 6))
    assert now == {"user_id": "dee", "override_id": "o1", "until": "2026-12-10T00:00:00+00:00"}
    assert who_is_on_call(SCHEDULE, covers, utc(2026, 12, 10, 6))["user_id"] == "eve"
    assert who_is_on_call(SCHEDULE, covers, utc(2026, 12, 10, 13))["user_id"] == "dee"
    assert who_is_on_call(SCHEDULE, covers, utc(2026, 12, 11, 0))["user_id"] == "ana"


def test_shifts_list_handovers_and_cover():
    covers = [{"id": "o1", "user_id": "dee", "starts_at": "2026-12-15T00:00:00+00:00",
               "ends_at": "2026-12-16T00:00:00+00:00", "created_at": "2026-12-01T00:00:00+00:00"}]
    out = shifts(SCHEDULE, covers, utc(2026, 12, 13), utc(2026, 12, 22))
    assert [(s["user_id"], s["starts_at"][:16]) for s in out] == [
        ("ana", "2026-12-13T00:00"),
        ("ben", "2026-12-14T09:00"),
        ("dee", "2026-12-15T00:00"),
        ("ben", "2026-12-16T00:00"),
        ("cy", "2026-12-21T09:00"),
    ]
    assert out[-1]["ends_at"].startswith("2026-12-22T00:00")
    assert who_is_on_call(SCHEDULE, covers, utc(2026, 12, 14, 10))["until"] == "2026-12-15T00:00:00+00:00"


def test_one_person_never_hands_over():
    solo = {**SCHEDULE, "members": ["ana"]}
    assert who_is_on_call(solo, [], utc(2026, 12, 10))["until"] is None


def test_unknown_zones_fall_back_to_utc():
    assert str(zone("Mars/Base")) == "UTC" and str(zone(None)) == "UTC"
    assert valid_zone("Asia/Kolkata") and not valid_zone("Mars/Base")
