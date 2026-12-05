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


def _archived_mood_alarm(today):
    pid = "mood_shift:lower"
    state = brain.fresh_state()
    for elapsed, expected in ((0, "candidate"), (7, "emerging"), (54, "archived")):
        result = brain.update(state, mood_history(today, elapsed), today + timedelta(days=elapsed))
        state = result.new_state
        assert state["patterns"][pid].state == expected
    return state


def test_previously_surfaced_archived_mood_alarm_keeps_its_reanchored_baseline():
    today = date(2026, 10, 5)
    pid = "mood_shift:lower"
    state = _archived_mood_alarm(today)

    history = mood_history(today, 55)
    final_day = today + timedelta(days=55)
    fresh = brain.update(brain.fresh_state(), history, final_day)
    assert fresh.new_state["patterns"][pid].state == "candidate"
    continued = brain.update(brain.load_state(brain.dump_state(state)), history, final_day)
    assert continued.new_state["patterns"][pid].state == "archived"
    assert all(pattern.kind != "mood_shift" for pattern in continued.surfaced)


@pytest.mark.parametrize("earlier_observations", [1, 2])
def test_an_unconfirmed_older_record_does_not_hide_an_established_mood_alarm(earlier_observations):
    today = date(2026, 10, 5)
    pid = "mood_shift:lower"
    payload = json.loads(brain.dump_state(_archived_mood_alarm(today)))
    alarm = payload["patterns"][pid]
    previous_date = today - timedelta(days=8)
    payload["patterns"]["mood_shift:higher"] = {
        **alarm,
        "first_seen": previous_date.isoformat(),
        "first_qualified": previous_date.isoformat(),
        "qualification_days": [
            (previous_date + timedelta(days=i)).isoformat() for i in range(earlier_observations)
        ],
        "detail": {**alarm["detail"], "direction": "higher"},
    }
    loaded = brain.load_state(json.dumps(payload).encode())

    continued = brain.update(loaded, mood_history(today, 55), today + timedelta(days=55))

    assert continued.new_state["patterns"][pid].last_qualified == alarm["last_qualified"]
    assert continued.new_state["patterns"][pid].state == "archived"


@pytest.mark.parametrize("retained_evidence", [(7, 8, 14), (6, 7)])
def test_archived_alarm_keeps_baseline_after_older_qualification_dates_expire(retained_evidence):
    today = date(2026, 10, 5)
    pid = "mood_shift:lower"
    state = _archived_mood_alarm(today)
    alarm = state["patterns"][pid]
    saved_last_qualification = alarm.last_qualified
    assert alarm.first_qualified == (today + timedelta(days=7)).isoformat()
    alarm.qualification_days = [(today + timedelta(days=i)).isoformat() for i in retained_evidence]

    continued = brain.update(state, mood_history(today, 55), today + timedelta(days=55))

    assert continued.new_state["patterns"][pid].last_qualified == saved_last_qualification
    assert continued.new_state["patterns"][pid].state == "archived"


def test_archived_unconfirmed_alarm_with_short_evidence_keeps_its_original_baseline():
    today = date(2026, 10, 5)
    pid = "mood_shift:lower"
    state = _archived_mood_alarm(today)
    alarm = state["patterns"][pid]
    first = date.fromisoformat(alarm.first_qualified)
    alarm.qualification_days = [first.isoformat(), (first + timedelta(days=6)).isoformat()]
    followup = today + timedelta(days=55)

    result = brain.update(state, mood_history(today, 55), followup)

    assert result.new_state["patterns"][pid].state == "emerging"
    assert result.new_state["patterns"][pid].last_qualified == followup.isoformat()


@pytest.mark.parametrize(
    ("observations", "interval", "drop", "initial_multiple", "released_probability"),
    [
        (21, 1, 0.35, 1.75, 0.028527),
        (21, 1, 0.27, 1.75, 0.012314),
        (40, 2, 0.225, 1.5, 0.032467),
        (40, 1, 0.27, 1.75, 0.018737),
        (90, 1, 0.21, 1.75, 0.006308),
        (90, 1, 0.26, 1.75, 0.002409),
        (90, 1, 0.33, 1.75, 0.000494),
        (180, 1, 0.20, 1.75, 0.002113),
        (180, 1, 0.25, 1.75, 0.000625),
        (180, 1, 0.32, 1.75, 0.000064),
    ],
)
def test_mood_alarm_preserves_released_probabilities_for_measured_changes(
    observations, interval, drop, initial_multiple, released_probability
):
    today = date(2026, 12, 8)
    # Explicit check-ins establish a varying baseline. The last eleven
    # check-ins trend to a lower level following an initial larger drop.
    baseline = [0.2 if index % 2 == 0 else -0.2 for index in range(observations - 11)]
    moods = baseline + [-drop * initial_multiple] * 4 + [-drop] * 7
    entries = [
        JournalEntry(
            "",
            today - timedelta(days=interval * (observations - index - 1)),
            sentiment=mood,
        )
        for index, mood in enumerate(moods)
    ]

    result = brain.update(brain.fresh_state(), entries, today)

    alarm = result.new_state["patterns"]["mood_shift:lower"]
    assert alarm.detail["p_value"] == released_probability
