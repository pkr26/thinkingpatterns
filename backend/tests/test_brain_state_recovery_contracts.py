"""Journal recomputes recover valid evidence from older and malformed stores."""

import json
from datetime import date, timedelta

import pytest

from app.services import brain
from app.services.patterns import JournalEntry

TODAY = date(2026, 12, 8)
PHRASE = "The bus arrives before sunset every day."


def _repeated_writing():
    return [JournalEntry(PHRASE, TODAY - timedelta(days=age)) for age in range(14)]


def _saved_phrase():
    update = brain.update(brain.fresh_state(), _repeated_writing(), TODAY)
    payload = json.loads(brain.dump_state(update.new_state))
    pid = next(
        pid for pid, record in payload["patterns"].items() if record["kind"] == "recurring_phrase"
    )
    return payload, pid


def _round_trip(payload):
    return json.loads(brain.dump_state(brain.load_state(json.dumps(payload).encode())))


def test_saved_calendar_dates_sort_and_count_as_unique_days():
    payload, pid = _saved_phrase()
    old_dates = ["20261208", "2026-W50-1", "2026-12-07", "invalid", "20261206"]
    payload["patterns"][pid].update(
        first_seen="2026-W50-1",
        last_seen="20261208",
        first_qualified="20261208",
        qualification_days=old_dates,
        evidence_dates=old_dates,
    )

    record = _round_trip(payload)["patterns"][pid]

    assert record["first_seen"] == "2026-12-07"
    assert record["last_seen"] == record["first_qualified"] == "2026-12-08"
    assert (
        record["qualification_days"]
        == record["evidence_dates"]
        == [
            "2026-12-06",
            "2026-12-07",
            "2026-12-08",
        ]
    )


def test_corrupt_occurrence_count_does_not_discard_other_saved_patterns():
    payload, pid = _saved_phrase()
    payload["patterns"]["damaged"] = {**payload["patterns"][pid], "occurrences": float("inf")}

    recovered = _round_trip(payload)

    assert recovered["patterns"][pid]["occurrences"] == 14
    assert "damaged" not in recovered["patterns"]


@pytest.mark.parametrize("version", ["2", 3, None])
def test_unsupported_store_versions_restart_without_exposing_old_records(version):
    payload, _ = _saved_phrase()
    payload["v"] = version

    recovered = _round_trip(payload)

    assert recovered["patterns"] == recovered["muted"] == {}
    assert recovered["history"] == []


def test_malformed_history_does_not_drop_valid_history_or_patterns():
    payload, pid = _saved_phrase()
    actual = payload["history"]
    payload["history"] = [None, [], [TODAY.isoformat()], [75, []], [TODAY.isoformat(), {}], *actual]

    recovered = _round_trip(payload)

    assert recovered["history"] == actual
    assert pid in recovered["patterns"]


def test_saved_mute_preferences_admit_only_valid_true_flags_and_bounded_ids():
    payload, pid = _saved_phrase()
    longest = "x" * 128
    payload["muted"] = {
        pid: True,
        "a": True,
        longest: True,
        "y" * 129: True,
        "": True,
        "disabled": False,
        "number": 1,
        "string": "true",
    }

    assert _round_trip(payload)["muted"] == {pid: True, "a": True, longest: True}


def test_history_and_mute_memory_stay_bounded_when_loading_an_oversized_store():
    payload, pid = _saved_phrase()
    payload["history"] = [
        [(TODAY - timedelta(days=offset)).isoformat(), [pid]] for offset in reversed(range(91))
    ]
    payload["muted"] = {f"phrase:{number:03x}": True for number in range(101)}

    recovered = _round_trip(payload)

    assert len(recovered["history"]) == 90
    assert len(recovered["muted"]) == 100
    assert pid in recovered["patterns"]


@pytest.mark.parametrize(("days_since_qualification", "is_new"), [(7, True), (8, False)])
def test_loaded_cards_use_the_visible_new_pattern_age(days_since_qualification, is_new):
    payload, pid = _saved_phrase()
    payload["patterns"][pid]["first_qualified"] = (
        TODAY - timedelta(days=days_since_qualification)
    ).isoformat()
    loaded = brain.load_state(json.dumps(payload).encode())

    result = brain.update(loaded, [], TODAY)
    (card,) = result.surfaced

    assert card.detail["is_new"] is is_new


def test_loaded_cards_keep_state_priority_and_separate_visible_and_muted_limits():
    payload, pid = _saved_phrase()
    original = payload["patterns"].pop(pid)
    for state, occurrences in (("confirmed", 14), ("emerging", 18), ("fading", 22)):
        for i in range(7):
            label = f"{state} thought {i:02}"
            payload["patterns"][label] = {
                **original,
                "state": state,
                "label": label,
                "occurrences": occurrences + i,
            }
    payload["patterns"]["confirmed thought 00"]["evidence_dates"] = [TODAY.isoformat()]
    for i in range(11):
        label = f"muted thought {i:02}"
        payload["patterns"][label] = {**original, "state": "confirmed", "label": label}
        payload["muted"][label] = True
    for state in ("candidate", "archived"):
        payload["patterns"][state] = {**original, "state": state, "label": f"{state} thought"}
    loaded = brain.load_state(json.dumps(payload).encode())

    result = brain.update(loaded, [], TODAY)

    expected_live = [
        f"{state} thought {i:02}" for state in ("confirmed", "emerging") for i in reversed(range(7))
    ]
    expected_live.extend(f"fading thought {i:02}" for i in reversed(range(1, 7)))
    expected_muted = [f"muted thought {i:02}" for i in range(10)]
    assert [card.label for card in result.surfaced] == expected_live + expected_muted
    assert all(card.detail["muted"] for card in result.surfaced[20:])
    assert all(card.detail["is_new"] is False for card in result.surfaced[20:])


def test_feedback_after_reload_ignores_invalid_counts_and_preserves_existing_feedback():
    payload, pid = _saved_phrase()
    payload["patterns"][pid]["feedback"] = {"resonated": "unreadable", "not_me": 4}
    loaded = brain.load_state(json.dumps(payload).encode())

    recomputed = brain.update(loaded, _repeated_writing(), TODAY, feedback=[(pid, True)])

    assert json.loads(brain.dump_state(recomputed.new_state))["patterns"][pid]["feedback"] == {
        "resonated": 1,
        "not_me": 4,
    }


@pytest.mark.parametrize(
    ("stored_feedback", "recovered_feedback"),
    [
        ({"resonated": 0, "not_me": 140}, {"resonated": 0, "not_me": 99}),
        ({"resonated": -3, "not_me": True}, {}),
    ],
)
def test_feedback_after_reload_keeps_only_bounded_integer_counts(
    stored_feedback, recovered_feedback
):
    payload, pid = _saved_phrase()
    payload["patterns"][pid]["feedback"] = stored_feedback

    assert _round_trip(payload)["patterns"][pid]["feedback"] == recovered_feedback


@pytest.mark.parametrize("damage", ["invalid-variant-list", "non-text-items"])
def test_matching_phrase_preserves_identity_when_optional_saved_text_is_malformed(damage):
    payload, pid = _saved_phrase()
    record = payload["patterns"].pop(pid)
    previous_pid = "phrase:previous-window-anchor"
    payload["patterns"][previous_pid] = record
    detail = record["detail"]
    if damage == "invalid-variant-list":
        detail["variants"] = None
    else:
        detail["phrase_anchor"] = {"text": "not an admitted anchor shape"}
        detail["variants"] = [1, *detail["variants"], None]
    loaded = brain.load_state(json.dumps(payload).encode())

    recomputed = brain.update(loaded, _repeated_writing(), TODAY)

    patterns = json.loads(brain.dump_state(recomputed.new_state))["patterns"]
    assert previous_pid in patterns
    assert pid not in patterns
    assert patterns[previous_pid]["occurrences"] == 14


@pytest.mark.parametrize(
    "saved_detail", [{"suppress_variant_seen": True}, {"variants": ["I want to die"]}]
)
def test_a_saved_phrase_keeps_its_sensitive_presentation(saved_detail):
    payload, pid = _saved_phrase()
    payload["patterns"][pid]["detail"].update(saved_detail)
    loaded = brain.load_state(json.dumps(payload).encode())

    recomputed = brain.update(loaded, [], TODAY)
    (card,) = [item for item in recomputed.surfaced if item.detail["pattern_pid"] == pid]

    assert card.detail["sensitive"] is True


def _work_journal(weekday):
    days = [TODAY - timedelta(days=offset) for offset in range(70)]
    return [
        JournalEntry(
            "The office meeting went well today."
            if day.weekday() == weekday
            else "I felt calm and grateful today.",
            day,
        )
        for day in days
    ]


def _saved_weekday_claims():
    state = brain.update(brain.fresh_state(), _work_journal(6), TODAY).new_state
    state = brain.update(state, _work_journal(2), TODAY + timedelta(days=1)).new_state
    state = brain.update(state, _work_journal(4), TODAY + timedelta(days=2)).new_state
    return json.loads(brain.dump_state(state))


@pytest.mark.parametrize("earlier_fork_expires", [False, True])
@pytest.mark.parametrize("suffix", [3, 10])
def test_semantic_fork_keeps_its_evidence_when_existing_fork_ids_have_gaps(
    earlier_fork_expires, suffix
):
    payload = _saved_weekday_claims()
    surviving_pid = f"temporal:work~{suffix}"
    saved_records = payload["patterns"]
    saved_records[surviving_pid] = saved_records.pop("temporal:work~3")
    if earlier_fork_expires:
        del saved_records["temporal:work~2"]
    earlier_qualification = saved_records[surviving_pid]["first_qualified"]
    loaded = brain.load_state(json.dumps(payload).encode())

    recomputed = brain.update(loaded, _work_journal(4), TODAY + timedelta(days=3))
    records = json.loads(brain.dump_state(recomputed.new_state))["patterns"]

    assert ("temporal:work~2" in records) == (not earlier_fork_expires)
    assert {pid for pid in records if pid.startswith("temporal:work~")} == {
        pid for pid in saved_records if pid.startswith("temporal:work~")
    }
    assert records[surviving_pid]["first_qualified"] == earlier_qualification
    assert records[surviving_pid]["last_qualified"] == (TODAY + timedelta(days=3)).isoformat()


def test_semantic_fork_prefers_the_earliest_identity_already_recorded_for_a_claim():
    payload = _saved_weekday_claims()
    patterns = payload["patterns"]
    later_fork = patterns["temporal:work~3"].copy()
    patterns["temporal:work~10"] = later_fork
    loaded = brain.load_state(json.dumps(payload).encode())
    tomorrow = TODAY + timedelta(days=3)

    recomputed = brain.update(loaded, _work_journal(4), tomorrow)

    records = json.loads(brain.dump_state(recomputed.new_state))["patterns"]
    assert records["temporal:work~3"]["last_qualified"] == tomorrow.isoformat()
    assert records["temporal:work~10"]["last_qualified"] == later_fork["last_qualified"]
