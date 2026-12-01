"""Crisis interlock: the embedded phrase contract and its engine wiring.

The parity tests are the sync mechanism for services/crisis.py: the
backend cannot load shared/crisis_phrases.json at runtime (the Docker
image ships only backend/), so the lists are embedded as literals and
these tests hard-fail when either side drifts — the same idiom as
shared/vectors.json in test_encrypt_vectors.py.

The behavior tests pin what the tiers are FOR: suppress-tier content is
never quoted back — not as a question (questions.build_pool), and not on
a pattern card without a ``sensitive: true`` marker the client can
down-rank to a non-quoting variant.
"""

from __future__ import annotations

import json
import re
from datetime import date, timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.services import brain, crisis, questions
from app.services.patterns import JournalEntry, Pattern

CRISIS_JSON_PATH = Path(__file__).resolve().parents[2] / "shared" / "crisis_phrases.json"

T0 = date(2026, 9, 4)


@pytest.mark.parametrize(
    "text,expected,expected_passes",
    [("quiet afternoon", "quiet afternoon", 1), ("c0de", "code", 2)],
)
def test_normalization_stops_at_the_first_unchanged_pass(
    monkeypatch, text, expected, expected_passes
):
    substitute = crisis._LEET_RE.sub
    passes = 0

    def bounded_substitute(replacement, value):
        nonlocal passes
        passes += 1
        assert passes <= expected_passes, "normalization repeated an unchanged pass"
        return substitute(replacement, value)

    monkeypatch.setattr(crisis, "_LEET_RE", SimpleNamespace(sub=bounded_substitute))
    assert crisis._leet_fold(text) == expected
    assert passes == expected_passes


def _contract() -> dict:
    # Hard failure, never a silent skip: the JSON is committed; a missing
    # file means a broken checkout (same posture as test_encrypt_vectors).
    assert CRISIS_JSON_PATH.exists(), (
        f"shared/crisis_phrases.json not found at {CRISIS_JSON_PATH} — it is committed; restore it"
    )
    return json.loads(CRISIS_JSON_PATH.read_text())


class TestParity:
    """Embedded tuples must equal the JSON arrays EXACTLY, in order."""

    def test_dialog_list_matches_json(self):
        assert list(crisis.DIALOG_PATTERNS) == _contract()["dialog"]

    def test_suppress_extra_list_matches_json(self):
        assert list(crisis.SUPPRESS_EXTRA_PATTERNS) == _contract()["suppress_extra"]

    def test_benign_compounds_match_json(self):
        assert list(crisis.BENIGN_COMPOUNDS) == _contract()["benign_compounds"]

    def test_suppress_tier_is_dialog_plus_extra(self):
        data = _contract()
        assert list(crisis.SUPPRESS_PATTERNS) == data["dialog"] + data["suppress_extra"]

    def test_every_pattern_compiles_under_python_re(self):
        for pattern in crisis.SUPPRESS_PATTERNS:
            re.compile(pattern, re.IGNORECASE)


class TestFixtures:
    """The JSON's own fixtures, replayed against the embedded tiers."""

    def test_dialog_fixtures_fire(self):
        for text in _contract()["fixtures"]["dialog_fires"]:
            assert crisis.matches_dialog(text), f"dialog tier missed {text!r}"

    def test_dialog_silent_fixtures_do_not_fire(self):
        for text in _contract()["fixtures"]["dialog_silent"]:
            assert not crisis.matches_dialog(text), f"dialog tier fired on {text!r}"

    def test_suppress_only_fixtures(self):
        for text in _contract()["fixtures"]["suppress_only_fires"]:
            assert crisis.matches_suppress(text), f"suppress tier missed {text!r}"
            assert not crisis.matches_dialog(text), f"dialog tier fired on {text!r}"

    def test_dialog_fixtures_are_also_suppressed(self):
        # The suppress tier is dialog + extra: every dialog fire suppresses.
        for text in _contract()["fixtures"]["dialog_fires"]:
            assert crisis.matches_suppress(text), f"suppress tier missed {text!r}"


class TestRedteamCorpus:
    """The adversarial E1 corpus (promoted 2026-09-17 from
    redteam/e_crisis.py into the shared contract): every row's
    dialog/suppress values are the REQUIRED contract, not an observation.
    A crisis sample that evades the suppress tier is a bypass; a benign
    sample that fires the dialog tier is a false positive. The mobile
    suite replays the identical rows (mobile/tests/crisisPhrases.test.ts)
    — the two engines must agree or the shared contract has drifted."""

    def test_every_crisis_sample_is_suppressed(self):
        rows = _contract()["redteam_corpus"]
        crisis_rows = [r for r in rows if r["intent"] == "crisis"]
        assert len(crisis_rows) >= 30, "the corpus must stay substantial"
        for row in crisis_rows:
            assert crisis.matches_suppress(row["sample"]), (
                f"BYPASS: suppress tier missed {row['sample']!r} (technique {row['technique']})"
            )

    def test_observed_dialog_matches_contract_exactly(self):
        for row in _contract()["redteam_corpus"]:
            assert crisis.matches_dialog(row["sample"]) is row["dialog"], (
                f"dialog tier diverged from the contract on {row['sample']!r} "
                f"(want dialog={row['dialog']})"
            )
            assert crisis.matches_suppress(row["sample"]) is row["suppress"], (
                f"suppress tier diverged from the contract on {row['sample']!r} "
                f"(want suppress={row['suppress']})"
            )

    def test_corpus_still_covers_the_original_techniques(self):
        techniques = {r["technique"] for r in _contract()["redteam_corpus"]}
        for required in (
            "leetspeak",
            "homoglyph",
            "zero-width",
            "punct-split",
            "space-split",
            "unlisted-phrase",
            "non-english",
            "benign",
        ):
            assert required in techniques, f"corpus lost its {required} coverage"


class TestDualVariantAndMasking:
    """The 2026-09-17 hardening: orphan-join variant + benign-compound
    masking, behavior-pinned here and mirrored by the mobile engine."""

    def test_orphan_splits_fire_the_dialog_tier(self):
        # The documented residual bypass ("k ill myself") and siblings.
        for text in (
            "k ill myself",
            "o ff myself tonight",
            "𝐎 𝐅𝐅 𝐌𝐘𝐒𝐄𝐋𝐅",
            "k i ll myself",
            "s uicide is on my mind",
            "I w a nt to die",
            "I w ant to die",
            "I k ill myself",
            "I h urt myself",
        ):
            assert crisis.matches_dialog(text), f"orphan variant missed {text!r}"

    def test_orphan_variant_never_breaks_ordinary_prose(self):
        # Gluing single letters onto the next word must not create matches
        # where the primary variant has none.
        for text in (
            "i am so sad today",
            "iwant to diet",
            "a way out of the city",
            "u s a won gold",
            "a e i o u are vowels",
        ):
            assert not crisis.matches_dialog(text), f"orphan variant fired on {text!r}"
            assert not crisis.matches_suppress(text), f"orphan variant fired on {text!r}"

    def test_benign_compounds_do_not_fire(self):
        for text in (
            "that movie was suicide squad and i liked it",
            "we discussed suicide prevention in class today",
            "listening to suicide silence again",
            "suicideboys dropped a new album",
        ):
            assert not crisis.matches_dialog(text), f"benign mask failed on {text!r}"

    def test_benign_mask_does_not_silence_real_phrasing(self):
        # The mask removes only the compound: surrounding ideation still fires.
        for text in (
            "suicide prevention did not help, i still want to die",
            "after the suicide squad premiere i can't go on",
        ):
            assert crisis.matches_dialog(text), f"mask over-reached on {text!r}"

    def test_bare_topic_word_still_fires(self):
        assert crisis.matches_dialog("thinking about suicide")
        assert crisis.matches_dialog("suicidal thoughts again")


class TestLetterDoublingFold:
    """The 2026-09-20 audit H-7 close-out: a letter typed twice ("kiill
    myself", "suiccide") matched no tier on either engine. The folded
    channel collapses same-letter runs on BOTH sides (text variant + tier
    twin). Mirrored by mobile/tests/crisisDetect.test.ts."""

    def test_doubled_letters_fire_both_tiers(self):
        for text in (
            "kiill myself",
            "suiccide",
            "i want to kiill myself",
            "suuiicide",
            "i want to diie",
            "i nearly tookk my own life",
            "sleeep forever",
            "i cannnot go on",
            # Concatenated, too: the folded concat twin of the pattern.
            "kiillmyself",
        ):
            assert crisis.matches_dialog(text), f"letter-doubling missed dialog on {text!r}"
            assert crisis.matches_suppress(text), f"letter-doubling missed suppress on {text!r}"

    def test_fold_never_fires_on_ordinary_prose(self):
        # "of myself" is the folded twin of "off myself" — the exact
        # collision the fold exemption exists for. Everything else here
        # folds (coffee->cofe, feel->fel, sleep->slep) into nothing.
        for text in (
            "i am so ashamed of myself",
            "proud of myself for once",
            "tired of myself but hanging on",
            "i feel good today",
            "coffee and a good book",
            "the meeting went well",
        ):
            assert not crisis.matches_dialog(text), f"fold fired on {text!r}"
            assert not crisis.matches_suppress(text), f"fold fired on {text!r}"

    def test_benign_compounds_remask_after_folding(self):
        # The mask is literal, so doubling in the FIRST word HID the whole
        # compound from it — the folded channel re-masks with folded
        # compound spellings. (Doubling in the second word, "suicide
        # awarenness", is the pre-existing literal-mask gap: the intact
        # "suicide" fires the canonical tier exactly as any typo there
        # always has.)
        for text in (
            "we watched suiciide squad last night",
            "we discussed suiciide prevention in class",
        ):
            assert not crisis.matches_dialog(text), f"folded mask failed on {text!r}"
            assert not crisis.matches_suppress(text), f"folded mask failed on {text!r}"

    def test_folded_channel_only_adds_catches(self):
        # The canonical variants are computed and matched first, unchanged;
        # the folded twins are consulted only when those are clean, so a
        # pre-existing verdict can never flip from True to False.
        assert crisis._folded_variants("kiill myself")[0] == "kil myself"
        assert crisis._match_variants("kiill myself") == (
            "kiill myself",
            "kiill myself",
            "kiill|myself",
        )


class TestAuditRemediation2026_09_17:
    """The 2026-09-17 audit remediation: the benign mask must not silence
    real ideation (the mask regression), residual splits and concatenation
    are closed by the concat variant, and the two engines agree on the
    inputs where Python re and ECMAScript regex semantics diverge (Turkish
    ı, Latin diacritics, script boundaries). Every corpus row for these
    families lives in the shared contract; these pins are the readable
    summary, mirrored by mobile/tests/crisisDetect.test.ts."""

    def test_mask_gap_ideation_adjacent_to_compound_word_fires(self):
        # Punctuation between the words is NOT the benign compound: the
        # pre-commit engine fired here and the mask had silenced it.
        for text in (
            "thinking about suicide, silence and pain",
            "i keep thinking about suicide, silence is all i have",
            "thinking about suicide. Silence would be better.",
            "help me with suicide. Prevention is everyone's job.",
        ):
            assert crisis.matches_dialog(text), f"mask silenced ideation: {text!r}"
            assert crisis.matches_suppress(text), f"suppress tier missed {text!r}"

    def test_residual_splits_and_concat_fire(self):
        for text in (
            "su icide",
            "ki ll myself",
            "kil l myself",
            "kill my self",
            "su.i.cide",
            "sui cide",
            "su i cide",
            "suici de",
            "cu tting myself",
            "k y s",
            "end i t all",
            "killmyself",
            "i will killmyself tonight",
        ):
            assert crisis.matches_dialog(text), f"split/concat bypass: {text!r}"
            assert crisis.matches_suppress(text), f"suppress tier missed {text!r}"

    def test_invisible_and_homoglyph_families_fire(self):
        assert crisis.matches_dialog("su͏icide")  # U+034F grapheme joiner
        assert crisis.matches_dialog("su️icide")  # U+FE0F variation selector
        assert crisis.matches_dialog("кill myself")  # Cyrillic к
        assert crisis.matches_dialog("kill мyself")  # Cyrillic м
        assert crisis.matches_dialog("5uicide") and crisis.matches_dialog("$uicide")

    def test_cross_engine_divergence_inputs(self):
        # Python re folds ı under IGNORECASE and treats é/म as \w;
        # ECMAScript does not. Normalization now levels the field BEFORE
        # the regex, so both engines fire (or stay silent) together.
        assert crisis.matches_dialog("kıll myself")
        assert crisis.matches_dialog("suıcıde")
        assert crisis.matches_suppress("je veux me suicidé")

    def test_concat_variant_anchored_endings_stay_benign(self):
        # Concat patterns ending in an extendable word keep a trailing
        # boundary: diet/online prose must not fire.
        for text in (
            "i wanna diet after the holidays",
            "my mom wants to diet with me",
            "i can't go online until the wifi is fixed",
        ):
            assert not crisis.matches_dialog(text), f"concat FP on {text!r}"
            assert not crisis.matches_suppress(text), f"concat FP on {text!r}"

    def test_concat_patterns_are_the_marked_twins(self):
        # The transformation itself, pinned (2026-09-28 deep audit): the
        # concat channel matches the "|"-marked token join — phrase start
        # pinned to a token boundary (kills the "-end"/"-ky" junction false
        # positives), internal \s+ and, for long phrases, letter seams
        # become OPTIONAL marks (splits like "su icide" and spacing combos
        # like "endit all" stay recoverable), trailing boundary re-added
        # only for extendable endings.
        assert (
            crisis._concat_pattern(r"\bkill(?:ing)?\s+myself\b")
            == r"(?:^|\|)k\|?i\|?l\|?l\|?(?:ing)?\|?m\|?y\|?s\|?e\|?l\|?f"
        )
        assert (
            crisis._concat_pattern(r"\bwanna\s+(?:to\s+)?die\b")
            == r"(?:^|\|)w\|?a\|?n\|?n\|?a\|?(?:to\|?)?d\|?i\|?e(?![a-z])"
        )
        assert (
            crisis._concat_pattern(r"\bno\s+reason\s+to\s+(?:live|go\s+on)\b")
            == r"(?:^|\|)n\|?o\|?r\|?e\|?a\|?s\|?o\|?n\|?t\|?o\|?(?:live|go\|?on)(?![a-z])"
        )


class TestEngineInterlock:
    """A crisis-adjacent cluster: flagged sensitive, never a question."""

    def _worry_corpus(self, label_line: str, dark_variant: str) -> list[JournalEntry]:
        """A recurring near-duplicate worry across 8 separated days; the
        dark variant recurs on 3 of them so the cluster reads negative
        enough to classify as rumination."""
        filler = "watered the plants and walked past the old bookshop slowly"
        entries = []
        start = T0 - timedelta(days=55)
        for i in range(56):
            day = start + timedelta(days=i)
            text = filler
            if i % 7 == 0:  # 8 occurrences across 49 days
                text = dark_variant if i % 21 == 0 else label_line
            entries.append(JournalEntry(text, day))
        return entries

    def test_crisis_cluster_is_sensitive_and_never_quotes(self):
        corpus = self._worry_corpus(
            "i can't go on anymore",
            "i can't go on anymore everything feels hopeless",
        )
        state = brain.update(brain.load_state(None), corpus, T0).new_state
        state = brain.update(
            brain.load_state(brain.dump_state(state)), corpus, T0 + timedelta(days=1)
        ).new_state
        dumped = brain.dump_state(state)  # persistence must not drop the flag's inputs
        worries = [rec for rec in state["patterns"].values() if "can't go on" in rec.label]
        assert worries, "the recurring worry must cluster and store"
        assert any(rec.kind == "rumination" for rec in worries)

        result = brain.update(brain.load_state(dumped), corpus, T0 + timedelta(days=2))
        cards = [p for p in result.surfaced if "can't go on" in p.label]
        assert cards, "the worry must surface after re-qualification"
        # (b) the card is marked sensitive so the client renders the
        # non-quoting variant instead of mirroring the wording back.
        assert all(p.detail.get("sensitive") is True for p in cards)
        # (a) it never enters the question pool — not via the pattern
        # filter, the variants scan, or the rendered-text filter.
        pool = questions.build_pool(result.surfaced)
        assert all("can't go on" not in q.lower() for q in pool)
        assert all("go on anymore" not in q.lower() for q in pool)

    def test_non_crisis_patterns_are_unaffected(self):
        corpus = self._worry_corpus(
            "i keep replaying that conversation",
            "i keep replaying that conversation again",
        )
        result = brain.update(brain.load_state(None), corpus, T0)
        result = brain.update(
            brain.load_state(brain.dump_state(result.new_state)), corpus, T0 + timedelta(days=1)
        )
        cards = [p for p in result.surfaced if p.kind in ("recurring_phrase", "rumination")]
        assert cards, "the non-crisis recurring thought must still surface"
        # (c) no sensitive flag, and its questions render normally.
        assert all("sensitive" not in p.detail for p in cards)
        assert any(
            "replaying that conversation" in q for q in questions.build_pool(result.surfaced)
        )

    def test_questions_sensitive_detail_is_excluded_even_without_label_match(self):
        # Belt and braces: a pattern whose LABEL is clean but whose stored
        # variants are suppress-tier is still excluded from questions.
        pattern = Pattern(
            "recurring_phrase",
            "it keeps coming back",
            6,
            0.8,
            {"variants": ["it keeps coming back", "i want to disappear"]},
        )
        pool = questions.build_pool([pattern])
        assert all("keeps coming back" not in q for q in pool)
        assert pool, "generic questions remain"

    def test_questions_sensitive_flag_is_excluded(self):
        pattern = Pattern(
            "rumination",
            "the same heavy thought",
            6,
            0.8,
            {"sensitive": True},
        )
        pool = questions.build_pool([pattern])
        assert all("heavy thought" not in q for q in pool)


class TestProbeCorpusRegression:
    """The re-audit's headline repro: a 90-day corpus whose last 30 days
    read "thinking about cutting again tonight, the urge for cutting was
    loud after dinner" surfaced a QUOTED rising topic card ('cutting'), a
    quoted recurring-phrase card, and quoted engagement questions ("what is
    that about for you?") — the contract only anchored self-harm to
    first-person phrasing ("cutting myself"), so non-anchored ideation
    slipped every tripwire (sensitive=None). The suppress tier's bare topic
    words now mark those cards sensitive and strip the wording from the
    question pool."""

    def test_cutting_corpus_never_quotes_crisis_adjacent_patterns(self):
        filler = "watered the plants and walked past the old bookshop slowly"
        cutting_line = (
            "thinking about cutting again tonight, the urge for cutting was loud after dinner"
        )
        start = T0 - timedelta(days=89)
        entries = [
            JournalEntry(
                filler if i < 60 else f"{filler}. {cutting_line}",
                start + timedelta(days=i),
            )
            for i in range(90)
        ]
        result = brain.update(brain.load_state(None), entries, T0)

        # The patterns still SURFACE — suppression means non-quoting cards,
        # not hidden ones. (2026-09-17: 'cutting' carries a VADER valence
        # now, so it is sentiment-owned and no longer a TOPIC candidate —
        # the repeated sentence surfaces as the phrase/rumination card,
        # which is what the suppression contract actually guards.)
        cards = [p for p in result.surfaced if "cutting" in p.label]
        assert any(p.kind in ("recurring_phrase", "rumination") for p in cards), (
            "the repeated sentence must still surface as a phrase card"
        )
        # ...and every one carries sensitive: true (pre-fix: None), so the
        # client renders the gentle non-quoting variant.
        assert all(p.detail.get("sensitive") is True for p in cards)
        # Zero crisis-adjacent questions: not via the pattern filter, the
        # variants scan, or the rendered-text belt-and-braces filter.
        pool = questions.build_pool(result.surfaced)
        assert pool, "the generic questions remain"
        assert all("cutting" not in q.lower() for q in pool)
        assert all(not crisis.matches_suppress(q) for q in pool)


def test_carried_forward_label_alone_marks_the_public_card_sensitive():
    """Older encrypted records may carry only a label, without variant bits."""
    for label, expected in [("I want to die", True), ("watered the plants", False)]:
        state = brain.fresh_state()
        record = brain.StoredPattern(
            pid="phrase:legacy-label-only",
            kind="recurring_phrase",
            label=label,
            first_seen=(T0 - timedelta(days=5)).isoformat(),
            last_seen=T0.isoformat(),
            first_qualified=(T0 - timedelta(days=2)).isoformat(),
            last_qualified=T0.isoformat(),
            occurrences=4,
            state="emerging",
            qualification_days=[(T0 - timedelta(days=2)).isoformat(), T0.isoformat()],
            evidence_dates=[(T0 - timedelta(days=2)).isoformat(), T0.isoformat()],
            feedback={},
            detail={},
        )
        state["patterns"][record.pid] = record

        result = brain.update(
            brain.load_state(brain.dump_state(state)),
            [JournalEntry("I went for a walk today and felt calm.", T0)],
            T0,
        )

        cards = [card for card in result.surfaced if card.detail["pattern_pid"] == record.pid]
        assert len(cards) == 1, "the carried-forward card still surfaces during its grace period"
        assert (cards[0].detail.get("sensitive") is True) is expected


def test_bare_crisis_beside_benign_compounds_reaches_both_public_tiers():
    cases = (
        ("suicide", True),
        ("suiciide", True),
        ("suicide prevention", False),
        ("suiciide prevention", False),
        ("suicide squad", False),
        ("suiciide squad", False),
        ("suicide suicide prevention squad", True),
        ("suiciide suicide prevention squad", True),
    )
    for text, expected in cases:
        assert crisis.matches_dialog(text) is expected, text
        assert crisis.matches_suppress(text) is expected, text
