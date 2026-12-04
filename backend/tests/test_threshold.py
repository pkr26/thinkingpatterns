"""Analysis availability and writing activity."""

from __future__ import annotations

from datetime import date, timedelta

import pytest

from app.services import threshold
from app.services.threshold import Phase, evaluate

BASE = date(2026, 7, 1)


def test_empty_is_baseline():
    state = evaluate([])
    assert state.phase is Phase.BASELINE
    assert state.active_days == 0
    assert state.days_remaining == 1


@pytest.mark.parametrize(
    "days,expected_phase",
    [
        (1, "insight"),
        (29, "insight"),
        (30, "insight"),
        (31, "insight"),
        (100, "insight"),
    ],
)
def test_phase_boundary(days, expected_phase):
    dates = [BASE + timedelta(days=i) for i in range(days)]
    assert evaluate(dates).phase.value == expected_phase


def test_duplicate_dates_count_once():
    dates = [BASE] * 50
    assert evaluate(dates).active_days == 1
    assert evaluate(dates).phase is Phase.INSIGHT


def test_gap_days_do_not_block_unlock():
    # "continuous writing" is implemented as distinct active days: life happens,
    # a missed day pauses progress but never resets it.
    dates = [BASE + timedelta(days=i * 2) for i in range(30)]  # every other day, 60-day span
    state = evaluate(dates)
    assert state.active_days == 30
    assert state.phase is Phase.INSIGHT


@pytest.mark.parametrize("active", [1, 10, 29, 30, 45])
def test_existing_history_never_has_a_countdown(active):
    dates = (BASE + timedelta(days=i) for i in range(active))
    state = evaluate(dates, today=BASE + timedelta(days=active - 1))
    assert state.days_remaining == 0
    assert state.streak == active


def test_streak_consecutive_ending_today():
    today = date(2026, 9, 3)
    dates = [today - timedelta(days=i) for i in (0, 1, 2, 3)]
    assert evaluate(dates, today=today).streak == 4


def test_streak_with_gap():
    today = date(2026, 9, 3)
    dates = [today - timedelta(days=i) for i in (0, 1, 5, 6)]
    assert evaluate(dates, today=today).streak == 2


def test_streak_yesterday_grace():
    today = date(2026, 9, 3)
    dates = [today - timedelta(days=1), today - timedelta(days=2)]
    assert evaluate(dates, today=today).streak == 2


def test_streak_broken_when_stale():
    today = date(2026, 9, 3)
    dates = [today - timedelta(days=5), today - timedelta(days=6)]
    assert evaluate(dates, today=today).streak == 0


def test_streak_empty():
    assert evaluate([], today=BASE).streak == 0


def test_none_dates_ignored():
    assert threshold.count_active_days([None, BASE, None, BASE]) == 1
