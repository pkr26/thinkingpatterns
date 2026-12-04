"""An established native mood alarm stops renewing at the re-anchor day."""

import json
from dataclasses import replace
from datetime import date, timedelta

import pytest

from app.services import brain
from app.services.patterns import JournalEntry


def mood_history(today: date, extra_days: int = 0) -> list[JournalEntry]:
    start = today - timedelta(days=83)
    entries = []
    for index in range(84 + extra_days):
        day = start + timedelta(days=index)
        if day == today - timedelta(days=4):
            mood = -0.9
        elif day >= today - timedelta(days=13):
            mood = -0.2
        else:
            mood = 0.05 if index % 2 else -0.05
        entries.append(JournalEntry("ordinary day notes", day, sentiment=mood))
    return entries


def test_native_mood_alarm_reanchors_at_twenty_one_days_of_observed_evidence():
    today = date(2026, 10, 5)
    entries = mood_history(today)

    first = brain.update(brain.fresh_state(), entries, today)
    state = first.new_state
    (record,) = [
        record
        for record in json.loads(brain.dump_state(state))["patterns"].values()
        if record["kind"] == "mood_shift"
    ]
    assert record["state"] == "candidate"
    boundary = date.fromisoformat(record["first_seen"]) + timedelta(days=21)
    assert boundary > today

    previous = None
    for offset in range(1, (boundary - today).days + 1):
        day = today + timedelta(days=offset)
        entries.append(JournalEntry("ordinary day notes", day, sentiment=-0.2))
        result = brain.update(brain.load_state(brain.dump_state(state)), entries, day)
        state = result.new_state
        cards = [
            card
            for card in result.surfaced
            if card.kind == "mood_shift" and card.detail["direction"] == "lower"
        ]
        if day == boundary - timedelta(days=1):
            (previous,) = cards
            assert previous.detail["last_seen"] == day.isoformat()
        elif day == boundary:
            (current,) = cards
            assert previous is not None
            # The actual stored alarm has aged 21 days. The native chart
            # relearns the following stable observations as its new normal,
            # so another identical report must not renew that old alarm.
            assert current.detail["last_seen"] == previous.detail["last_seen"]
            assert current.detail["first_seen"] == previous.detail["first_seen"]


@pytest.mark.parametrize("archive_before_followup", [False, True])
def test_unconfirmed_mood_alarm_keeps_its_baseline_for_followup(archive_before_followup):
    today = date(2026, 10, 5)
    entries = mood_history(today)
    state = brain.update(brain.fresh_state(), entries, today).new_state
    pid = "mood_shift:lower"
    assert state["patterns"][pid].state == "candidate"
    followup = date.fromisoformat(state["patterns"][pid].first_seen) + timedelta(days=21)

    if archive_before_followup:
        quiet = [
            replace(entry, sentiment=0.05 if i % 2 else -0.05) for i, entry in enumerate(entries)
        ]
        quiet_day = today + timedelta(days=8)
        state = brain.update(state, quiet, quiet_day).new_state
        assert state["patterns"][pid].state == "archived"

    history = mood_history(today, (followup - today).days)
    continued = brain.update(brain.load_state(brain.dump_state(state)), history, followup)
    (card,) = [pattern for pattern in continued.surfaced if pattern.kind == "mood_shift"]
    assert card.detail["pattern_pid"] == pid
    assert card.detail["pattern_state"] == "emerging"
    assert card.detail["last_seen"] == followup.isoformat()


def test_previously_surfaced_archived_mood_alarm_keeps_its_reanchored_baseline():
    today = date(2026, 10, 5)
    pid = "mood_shift:lower"
    state = brain.fresh_state()
    for elapsed, expected in ((0, "candidate"), (7, "emerging"), (54, "archived")):
        result = brain.update(state, mood_history(today, elapsed), today + timedelta(days=elapsed))
        state = result.new_state
        assert state["patterns"][pid].state == expected

    history = mood_history(today, 55)
    final_day = today + timedelta(days=55)
    fresh = brain.update(brain.fresh_state(), history, final_day)
    assert fresh.new_state["patterns"][pid].state == "candidate"
    continued = brain.update(brain.load_state(brain.dump_state(state)), history, final_day)
    assert continued.new_state["patterns"][pid].state == "archived"
    assert all(pattern.kind != "mood_shift" for pattern in continued.surfaced)
