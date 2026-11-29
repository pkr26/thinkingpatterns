"""Cross-platform brain-vector parity guard (server side).

shared/brain_vectors.json is the contract between the Python engine and
the mobile on-device port (mobile/src/brain/). The mobile suite runs the
TS modules against these vectors; THIS test regenerates them from the
live Python engine and compares, so a server-side engine change that
would silently break on-device parity fails here first — the same
standing the crypto vectors enjoy on both sides.

If this test fails after an intentional engine change, regenerate:
    cd backend && ../.venv/bin/python scripts/gen_brain_vectors.py
"""

from __future__ import annotations

import json
import math
from pathlib import Path

import pytest

from app.services import brain, statsig
from app.services.patterns import WORD_RE

VECTORS = Path(__file__).resolve().parents[2] / "shared" / "brain_vectors.json"


def _tokens(text: str) -> list[str]:
    # The ENGINE's exact tokenization — the fold included (2026-09-20
    # audit H-8). A hand-copied regex would silently pin drift instead of
    # catching it the day one side changes tokenization.
    tokens = WORD_RE.findall(brain._fold_sentiment_text(text.lower()))
    # Independent audit 2026-09-27: canonical emoji tokenization, same as
    # the generator — bare VS16 base spellings count like qualified ones.
    tokens.extend(brain._emoji_tokens(text))
    return tokens


def test_sentiment_vectors_match_the_live_engine():
    payload = json.loads(VECTORS.read_text())
    for case in payload["sentiment"]:
        tokens = _tokens(case["text"])
        assert brain.sentiment_score(tokens) == case["score"], case["text"]
        pa, na = brain.sentiment_components(tokens)
        assert round(pa, 6) == case["pa"], case["text"]
        assert round(na, 6) == case["na"], case["text"]


@pytest.mark.parametrize(
    ("language", "asset"), [("en", "sentiment_lexicon"), ("es", "sentiment_lexicon_es")]
)
def test_each_shipped_word_preserves_its_language_specific_sentiment(language, asset):
    """Exercise the scorer against the published cross-platform vocabulary."""
    shared = json.loads(VECTORS.with_name("brain_lexicon.json").read_text())
    contrasts = set(shared["word_sets"]["but_words"])
    for word, valence in shared[asset].items():
        expected = 0.0 if word in contrasts else valence / 4.0
        assert brain.sentiment_score([word], language=language) == expected, word


def test_each_shipped_emoji_preserves_its_sentiment():
    shared = json.loads(VECTORS.with_name("brain_lexicon.json").read_text())
    for emoji, valence in shared["emoji_valences"].items():
        assert brain.sentiment_score(_tokens(emoji)) == valence / 4.0, emoji


def test_stats_vectors_match_the_live_engine():
    # 2026-09-30 (first Linux CI run of regenerated vectors): math.erfc
    # differs between libm implementations in the last ULP (macOS
    # 0.15729920705028516 vs glibc 0.15729920705028513 for erfc(1.0)), so
    # the STATISTICS vectors compare at the documented 1e-9 tolerance (the
    # generator's own contract) — sentiment keeps exact equality above.
    payload = json.loads(VECTORS.read_text())
    for z, expected in payload["stats"]["erfc"]:
        assert math.erfc(z) == pytest.approx(expected, abs=1e-9)
    for xs, ys, expected in payload["stats"]["pearson"]:
        assert brain._pearson(xs, ys) == pytest.approx(expected, abs=1e-9)
    for r1, n1, r2, n2, expected in payload["stats"]["fisher_z"]:
        assert statsig.fisher_z_difference_p(r1, n1, r2, n2) == pytest.approx(expected, abs=1e-9)


def test_full_engine_update_vectors_match_the_live_engine():
    """Audit round 2 (2026-09-21) F-1: the `updates` section — the Phase-3
    acceptance gate for the on-device port — was pinned by no test on
    either platform. Re-run the generator's corpus-building + engine-update
    logic in-process (the exact importable code path
    `python scripts/gen_brain_vectors.py` uses) and require equality with
    the committed JSON, float-for-float after the script's 9-decimal
    rounding: a hand-edit or an engine regression in the full-engine cases
    now fails here instead of passing silently."""
    from scripts import gen_brain_vectors

    payload = json.loads(VECTORS.read_text())
    # The json round-trip normalizes tuples to lists exactly as the
    # script's own serialization does; float equality survives repr's
    # shortest round-trip, so a last-bit engine drift fails here.
    regenerated = json.loads(json.dumps(gen_brain_vectors.build_update_cases()))
    assert [c["name"] for c in regenerated] == [c["name"] for c in payload["updates"]]
    assert regenerated == payload["updates"]


def test_lexicon_artifact_matches_the_live_engine():
    """The dumped lexicon (shared + the mobile TS copy) must equal what the
    Python engine actually consults — a drifted artifact is a silent
    on-device scoring change."""
    lex_path = Path(__file__).resolve().parents[2] / "shared" / "brain_lexicon.json"
    ts_path = Path(__file__).resolve().parents[2] / "mobile" / "src" / "brain" / "lexicon.ts"
    shared = json.loads(lex_path.read_text())
    assert shared["sentiment_lexicon"] == brain.SENTIMENT_LEXICON
    assert shared["intensifiers"] == brain.INTENSIFIERS
    assert shared["irregular_forms"] == brain.IRREGULAR_FORMS
    assert shared["emoji_valences"] == brain.EMOJI_VALENCES
    assert shared["emoji_order"] == list(brain.EMOJI_VALENCES)
    assert shared["word_sets"]["negators"] == sorted(brain.NEGATORS)
    assert shared["word_sets"]["but_words"] == sorted(brain.BUT_WORDS)
    assert shared["word_sets"]["sense_words"] == sorted(brain.SENSE_WORDS)
    # The mobile TS module is the runtime consumer: same object, one file.
    ts_body = ts_path.read_text()
    start = ts_body.index("export const LEXICON = ")
    embedded = json.loads(ts_body[start + len("export const LEXICON = ") :].rstrip().rstrip(";"))
    assert embedded == shared
