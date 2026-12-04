"""Require evidence independent of the detected theme's words before associating the theme
with mood.
"""

from __future__ import annotations

from datetime import date, timedelta

from app.services import brain
from app.services.patterns import JournalEntry

T0 = date(2026, 9, 4)

# All-zero-valence, no-theme filler phrases (verified against the
# lexicons): the corpora must differ ONLY in the words under test.
NEUTRALS = (
    "ordinary day notes, chores and paperwork",
    "errands and laundry day, ordinary notes",
    "paperwork day, ordinary chores and notes",
    "ordinary sunday notes and bills",
)
# Use mildly valenced words for the sleep theme. Strong negatives in the positive control
# have no theme membership.
THEME_TEXTS = (
    "slept badly and woke up tired all morning",
    "restless night, drowsy and yawning by noon",
    "tossed and turned, sleepy and drained",
)
NEGATIVES = (
    "and felt awful and hopeless the whole day",
    "but grim and miserable anyway",
    "yet everything felt terrible and bleak",
)


def _corpus(with_negatives_on_theme_days: bool) -> list[JournalEntry]:
    """Theme days every third day (scattered across weekdays — an
    all-one-weekday corpus is cancelled by the engine's per-weekday
    deconfounding, which is a different, correct suppression)."""
    entries: list[JournalEntry] = []
    for i in range(104):
        d = T0 - timedelta(days=103 - i)
        if i % 3 == 1:
            extra = NEGATIVES[i % len(NEGATIVES)] if with_negatives_on_theme_days else ""
            entries.append(JournalEntry(THEME_TEXTS[i % len(THEME_TEXTS)] + extra, d))
        else:
            entries.append(JournalEntry(NEUTRALS[i % len(NEUTRALS)], d))
    return entries


def _surface(corpus: list[JournalEntry]):
    first = brain.update(brain.load_state(None), corpus, T0)
    grown = corpus + [
        JournalEntry("bad night, tired again", T0 + timedelta(days=1)),
        JournalEntry("restless and drowsy again", T0 + timedelta(days=2)),
    ]
    second = brain.update(
        brain.load_state(brain.dump_state(first.new_state)), grown, T0 + timedelta(days=2)
    )
    return second


class TestLexicalOverlapAloneMintsNoMoodTie:
    def test_sleep_words_without_a_real_tie_surfacing_no_mood_correlation(self) -> None:
        # Mood evidence on these days comes entirely from words used to detect sleep.
        corpus = _corpus(with_negatives_on_theme_days=False)
        result = _surface(corpus)
        ties = [p for p in result.surfaced if p.kind == "mood_correlation"]
        assert ties == [], f"lexical overlap alone must not mint a tie: {ties}"


class TestGenuineTieStillSurfaces:
    def test_theme_days_with_real_negative_content_surface_lower(self) -> None:
        # The SAME sleep theme, but the theme days genuinely read lower
        # through strong NON-theme negative words — the association lives
        # in the rest of the day's words and must survive de-contamination.
        corpus = _corpus(with_negatives_on_theme_days=True)
        result = _surface(corpus)
        ties = [p for p in result.surfaced if p.kind == "mood_correlation" and p.label == "sleep"]
        assert ties, f"the genuine tie must surface: {[(p.kind, p.label) for p in result.surfaced]}"
        assert ties[0].detail["direction"] == "lower"
        assert ties[0].detail["p_value"] < 0.05
