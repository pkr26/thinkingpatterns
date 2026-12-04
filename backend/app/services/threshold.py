"""Journal activity and analysis availability."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from enum import Enum
from typing import Iterable

FIRST_WRITING_DAY = 1


def _utc_today() -> date:
    """Return today in the UTC calendar used by entry-date validation."""
    return datetime.now(timezone.utc).date()


class Phase(str, Enum):
    BASELINE = "baseline"
    INSIGHT = "insight"


@dataclass(frozen=True)
class ThresholdState:
    active_days: int
    streak: int
    phase: Phase
    days_remaining: int


def count_active_days(dates: Iterable[date]) -> int:
    """Count distinct writing days, including the accepted forward grace day.

    UTC+14 clients may submit server-today + 1; that date counts toward
    unlocking insights just as it counts toward stored history.
    """
    return len({d for d in dates if d is not None})


def current_streak(dates: Iterable[date], today: date | None = None) -> int:
    """Count consecutive writing days ending today or yesterday.

    Anchor at the latest nonfuture date so a forward-grace entry cannot
    reset an otherwise continuous streak.
    """
    distinct = sorted({d for d in dates if d is not None})
    if not distinct:
        return 0
    today = today or _utc_today()
    anchor_candidates = [d for d in distinct if d <= today]
    if not anchor_candidates:
        return 0
    day = anchor_candidates[-1]
    if day not in (today, today - timedelta(days=1)):
        return 0
    streak = 0
    index = len(distinct) - 1
    # Skip any trailing future-dated entries so the walk starts at the anchor.
    while index >= 0 and distinct[index] > today:
        index -= 1
    while index >= 0 and distinct[index] == day:
        streak += 1
        day -= timedelta(days=1)
        index -= 1
    return streak


def evaluate(
    dates: Iterable[date],
    threshold: int = FIRST_WRITING_DAY,
    today: date | None = None,
) -> ThresholdState:
    """Report writing activity. Each detector determines its own evidence requirements."""
    if threshold < 1:
        raise ValueError("threshold must be at least 1 day")
    distinct = {d for d in dates if d is not None}
    active = len(distinct)
    phase = Phase.INSIGHT if active >= threshold else Phase.BASELINE
    return ThresholdState(
        active_days=active,
        streak=current_streak(distinct, today),
        phase=phase,
        days_remaining=max(0, threshold - active),
    )


def is_unlocked(dates: Iterable[date], threshold: int = FIRST_WRITING_DAY) -> bool:
    return evaluate(dates, threshold).phase is Phase.INSIGHT
