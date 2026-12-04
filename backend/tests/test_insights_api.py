"""End-to-end tests for encrypted journaling, evidence-based patterns and daily questions."""

from __future__ import annotations

import asyncio
import base64
from datetime import date, timedelta

import pytest

from app.locks import lifecycle_locks
from app.security import crypto
from tests.helpers import ClientEmulator, daterange

TODAY = date.today()  # question blobs are AAD-bound to the server's "today"
WORK_ANXIOUS = (
    "Deadline at work monday, the boss piled on another project and a "
    "late meeting. Anxious, stressed, dreading the presentation."
)
CALM = "Long walk by the river, felt calm and grateful. Cooked, ate well, slept deeply."


async def seed_corpus(client, emu, days: int) -> None:
    """Generate a calm journal with work anxiety on Sundays and every fifth day to separate
    weekday and theme effects.
    """
    # Age the account to match the corpus: the server (correctly) refuses
    # entries that predate the account, so a synthetic N-day history needs
    # an N-day-old account.
    await emu.backdate_account(client, days=days + 2)
    for i, day in enumerate(daterange(days, TODAY)):
        if day.weekday() == 6 or i % 5 == 0:  # Sunday, or scattered weekday
            await emu.create_entry(
                client, WORK_ANXIOUS, day, client_entry_id=f"w-{day.isoformat()}"
            )
        else:
            await emu.create_entry(client, CALM, day, client_entry_id=f"c-{day.isoformat()}")


async def test_supported_patterns_surface_with_repeated_evidence(client, monkeypatch):
    emu = ClientEmulator("longterm", "deep-password")
    await emu.register(client)
    # 70 days = 10 Sundays + ~12 scattered weekday work days: enough
    # mentions (≥8) for the base-rate-corrected temporal test and
    # within-weekday contrast for mood_correlation.
    await seed_corpus(client, emu, days=70)

    # Start two days before the shared UTC test date.
    monkeypatch.setattr("app.api.insights._utc_today", lambda: date.today() - timedelta(days=2))
    session_token = await emu.open_processing_session(client)
    recompute = await client.post(
        "/api/insights/recompute",
        headers={**emu.headers, "X-Processing-Token": session_token},
    )
    assert recompute.status_code == 200, recompute.text
    body = recompute.json()
    assert body["phase"] == "insight"
    assert body["active_days"] == 70
    assert body["analyzer"] == "brain"
    # Replication gate: statistical kinds (temporal, mood_correlation)
    # qualify as candidates on the first recompute day and surface only
    # after an INDEPENDENT second observation — a second recompute day
    # that adds new evidence. A next-day recompute of the UNCHANGED
    # corpus no longer promotes: consecutive recomputes share ~179/180
    # window days, so that was the same data scored twice.

    monkeypatch.setattr("app.api.insights._utc_today", lambda: date.today() + timedelta(days=1))
    # The fresh evidence: work entries on two days postdating the first
    # qualification, whatever weekday TODAY is.
    await emu.create_entry(client, WORK_ANXIOUS, TODAY - timedelta(days=1), client_entry_id="fw-1")
    await emu.create_entry(client, WORK_ANXIOUS, TODAY, client_entry_id="fw-2")
    second = await emu.recompute(client)
    assert second["phase"] == "insight"
    assert second["patterns_stored"] >= 2  # temporal + mood_correlation at minimum
    assert second["patterns_new"] >= 1  # newly surfaced on the second day

    insights = await emu.decrypt_insights(client)
    assert insights["phase"] == "insight"
    kinds = {p["kind"] for p in insights["stats"]["patterns"]}
    assert "temporal" in kinds and "mood_correlation" in kinds
    temporal = next(p for p in insights["stats"]["patterns"] if p["kind"] == "temporal")
    assert temporal["label"] == "work"
    assert temporal["detail"]["day"] == "Sunday"

    fake_today = date.today() + timedelta(days=1)
    question = await emu.decrypt_question(client, fake_today)
    assert question["for_date"] == fake_today.isoformat()
    assert question["question"].endswith("?")


async def test_recompute_releases_the_account_lifecycle_fence(client, settings, monkeypatch):
    emu = ClientEmulator("recompute-release", "deep-password")
    await emu.register(client)
    await emu.create_entry(client, CALM, TODAY)
    hold = lifecycle_locks.hold
    live_contexts = []

    def retain_until_verified(lock_key):
        context = hold(lock_key)
        live_contexts.append(context)
        return context

    # Keep the context alive after the request so a destructor cannot hide
    # a missing explicit exit on a long-lived worker.
    monkeypatch.setattr(lifecycle_locks, "hold", retain_until_verified)

    async def next_operation():
        async with lifecycle_locks.hold(f"llm-lifecycle:{emu.user_id}"):
            return True

    try:
        response = await emu.recompute(client)
        assert response["phase"] == "insight"
        contender = asyncio.create_task(next_operation())
        assert await asyncio.wait_for(contender, timeout=3)
    finally:
        for context in live_contexts:
            await context.__aexit__(None, None, None)


async def test_first_entry_can_be_analyzed_without_unearned_patterns(client, app):
    emu = ClientEmulator("newbie", "fresh-password")
    await emu.register(client)
    empty = (await client.get("/api/insights", headers=emu.headers)).json()
    assert (empty["phase"], empty["active_days"], empty["days_remaining"]) == ("baseline", 0, 1)

    await emu.create_entry(client, "An ordinary first day.", TODAY)
    summary = (await client.get("/api/insights", headers=emu.headers)).json()
    assert (summary["phase"], summary["active_days"], summary["days_remaining"]) == (
        "insight",
        1,
        0,
    )
    assert summary["blob"] is None
    body = await emu.recompute(client)
    assert body["analyzer"] == "brain"
    assert body["patterns_stored"] == 0
    assert body["question_stored"] is False
    assert len(app.state.key_store) == 0
    assert (await emu.decrypt_insights(client))["stats"]["patterns"] == []


async def test_short_history_can_show_a_supported_recurring_phrase(client):
    emu = ClientEmulator("early-repeat", "fresh-password")
    await emu.register(client)
    await emu.backdate_account(client, days=10)
    for offset in range(10):
        await emu.create_entry(
            client, "I walked down the path by the river.", TODAY - timedelta(days=offset)
        )

    result = await emu.recompute(client)
    assert result["active_days"] == 10
    cards = (await emu.decrypt_insights(client))["stats"]["patterns"]
    assert any(card["kind"] == "recurring_phrase" for card in cards)


@pytest.mark.parametrize("legacy_empty_journal", [False, True])
async def test_new_first_entry_retires_old_analysis_and_its_generation(
    client, app, legacy_empty_journal
):
    from sqlalchemy import delete, update

    from app.models import Entry, User
    from tests.helpers import TherapistEmulator

    patient = ClientEmulator("returning-writer", "fresh-password")
    therapist = TherapistEmulator("reflection-reader", "fresh-password")
    await patient.register(client)
    await therapist.register(client)
    code = await therapist.create_pairing_code(client)
    grant = await patient.grant_consent(client, code, therapist.wrap_pub_key, therapist.user_id)
    assert grant["status"] == 201
    await patient.backdate_account(client, days=10)
    for offset in range(10):
        await patient.create_entry(
            client,
            "I walked down the path by the river.",
            TODAY - timedelta(days=offset),
            f"old-{offset}",
        )
    old = await patient.recompute(client)
    assert old["question_stored"] and old["patterns_stored"]
    roster_url = "/api/therapist/patients"
    assert (await client.get(roster_url, headers=therapist.headers)).json()[0]["summary_blob"]
    if legacy_empty_journal:
        # The older delete path left derived ciphertext behind when the journal became empty.
        async with app.state.sessionmaker() as session:
            await session.execute(delete(Entry).where(Entry.user_id == patient.user_id))
            await session.execute(
                update(User)
                .where(User.id == patient.user_id)
                .values(entry_count=0, entry_blob_bytes=0)
            )
            await session.commit()
    else:
        for offset in range(10):
            response = await client.delete(f"/api/entries/old-{offset}", headers=patient.headers)
            assert response.status_code == 204

    await patient.create_entry(client, "A fresh journal.", TODAY)
    summary = (await client.get("/api/insights", headers=patient.headers)).json()
    assert summary["phase"] == "insight" and summary["active_days"] == 1
    assert summary["blob"] is None and summary["state_seq"] > old["state_seq"]
    assert (await client.get("/api/questions/today", headers=patient.headers)).status_code == 404
    assert (await client.get(roster_url, headers=therapist.headers)).json()[0][
        "summary_blob"
    ] is None
    clinician = (
        await client.get(f"{roster_url}/{patient.user_id}/insights", headers=therapist.headers)
    ).json()
    assert clinician["blob"] is None and clinician["state_seq"] == summary["state_seq"]
    dummy = base64.b64encode(bytes(32)).decode()
    stale = await client.post(
        "/api/insights/local-recompute",
        headers=patient.headers,
        json={
            "base_state_seq": old["state_seq"],
            "analysis_dates": [TODAY.isoformat()],
            "state_blob": dummy,
            "patterns_blob": dummy,
        },
    )
    assert stale.status_code == 409
    fresh = await patient.recompute(client)
    assert fresh["state_seq"] > summary["state_seq"]
    assert fresh["patterns_stored"] == 0 and not fresh["question_stored"]


@pytest.mark.parametrize("pending_token,status", [(None, 401), ("already-expired-session", 403)])
async def test_first_entry_recompute_requires_a_usable_processing_key(
    client, pending_token, status
):
    emu = ClientEmulator("first-day-progress", "fresh-password")
    await emu.register(client)
    await emu.create_entry(client, "An ordinary first day.", TODAY)
    headers = dict(emu.headers)
    if pending_token is not None:
        headers["X-Processing-Token"] = pending_token
    response = await client.post("/api/insights/recompute", headers=headers)
    assert response.status_code == status
    assert (await client.get("/api/insights", headers=emu.headers)).json()["blob"] is None


async def test_question_is_deterministic_within_day(client):
    emu = ClientEmulator("stable", "quiet-password")
    await emu.register(client)
    await seed_corpus(client, emu, days=35)

    # Sessions are single-use: one fresh session per recompute.
    first = await emu.recompute(client)
    second = await emu.recompute(client)
    assert first["question_stored"] and second["question_stored"]

    q1 = await emu.decrypt_question(client, TODAY)
    q2 = await emu.decrypt_question(client, TODAY)
    assert q1["question"] == q2["question"]


async def test_recompute_requires_processing_session(client, settings):
    emu = ClientEmulator("nosession", "p")
    await emu.register(client)
    await emu.create_entry(client, "hello", TODAY)

    missing = await client.post("/api/insights/recompute", headers=emu.headers)
    assert missing.status_code == 401

    bogus = await client.post(
        "/api/insights/recompute",
        headers={**emu.headers, "X-Processing-Token": "forged-token"},
    )
    assert bogus.status_code == 403


async def test_processing_session_is_single_use(client, settings):
    emu = ClientEmulator("onceonly", "p")
    await emu.register(client)
    await emu.create_entry(client, "hello", TODAY)

    token = await emu.open_processing_session(client)
    first = await client.post(
        "/api/insights/recompute",
        headers={**emu.headers, "X-Processing-Token": token},
    )
    assert first.status_code == 200
    replay = await client.post(
        "/api/insights/recompute",
        headers={**emu.headers, "X-Processing-Token": token},
    )
    # Replaying a consumed session token must not re-run analysis.
    assert replay.status_code == 403


async def test_processing_session_key_lifecycle(client, app, settings):
    emu = ClientEmulator("keys", "p")
    await emu.register(client)
    await emu.create_entry(client, "hello", TODAY)
    token = await emu.open_processing_session(client)
    assert len(app.state.key_store) == 1
    held = app.state.key_store.get(token)  # an owned copy, independent of the store
    assert held == emu.data_key
    assert app.state.key_store.destroy(token) is True
    # The copy the caller holds stays usable after the session is destroyed
    # (single-use flows depend on this), while the store no longer holds it.
    assert len(app.state.key_store) == 0
    from app.security import crypto as _crypto

    assert _crypto.decrypt(bytes(held), _crypto.encrypt(held, b"probe")) == b"probe"
    expired = await client.post(
        "/api/insights/recompute",
        headers={**emu.headers, "X-Processing-Token": token},
    )
    assert expired.status_code == 403


async def test_processing_session_rejects_bad_keys(client):
    emu = ClientEmulator("badkeys", "p")
    await emu.register(client)
    wrong_size = __import__("base64").b64encode(b"5-bytes!!").decode()
    response = await client.post(
        "/api/processing/sessions",
        headers=emu.headers,
        json={"data_key": wrong_size},
    )
    assert response.status_code == 422
    response = await client.post(
        "/api/processing/sessions",
        headers=emu.headers,
        json={"data_key": "@@not-b64@@"},
    )
    assert response.status_code == 422


async def test_tampered_entry_blob_fails_authentication(client):
    emu = ClientEmulator("tamper", "p")
    await emu.register(client)
    await seed_corpus(client, emu, days=31)

    # One clean recompute first, so the brain holds a prior state row: a
    # tampered ENTRY must still fail loudly even when the retry path (built
    # for tampered STATE) exists — amnesia must never mask entry tampering.
    await emu.recompute(client)

    # Corrupt one stored blob directly (a malicious server or bit rot).
    from sqlalchemy import select

    from app.models import Entry

    app = client._transport.app  # noqa: SLF001 — test reachability into state
    async with app.state.sessionmaker() as session:
        row = (
            (await session.execute(select(Entry).where(Entry.user_id == emu.user_id)))
            .scalars()
            .first()
        )
        corrupted = bytearray(bytes(row.blob))
        corrupted[-1] ^= 1
        row.blob = bytes(corrupted)
        await session.commit()

    session_token = await emu.open_processing_session(client)
    recompute = await client.post(
        "/api/insights/recompute",
        headers={**emu.headers, "X-Processing-Token": session_token},
    )
    assert recompute.status_code == 400
    assert "authentication" in recompute.json()["detail"]


async def test_wrong_data_key_cannot_recompute(client):
    emu = ClientEmulator("rightkey", "p")
    await emu.register(client)
    await seed_corpus(client, emu, days=31)

    # A session minted by ANOTHER account is refused outright (owner binding).
    stranger = ClientEmulator("stranger", "stranger-pass")
    await stranger.register(client)
    stranger_token = await stranger.open_processing_session(client)
    cross_user = await client.post(
        "/api/insights/recompute",
        headers={**emu.headers, "X-Processing-Token": stranger_token},
    )
    assert cross_user.status_code == 403

    # A session opened under this account but holding the WRONG key still
    # fails at GCM authentication during decryption.
    import base64

    stranger_key_b64 = base64.b64encode(stranger.data_key).decode()
    wrong_key_session = await client.post(
        "/api/processing/sessions",
        headers=emu.headers,
        json={"data_key": stranger_key_b64},
    )
    assert wrong_key_session.status_code == 201
    recompute = await client.post(
        "/api/insights/recompute",
        headers={**emu.headers, "X-Processing-Token": wrong_key_session.json()["session_token"]},
    )
    assert recompute.status_code == 400
    assert "authentication" in recompute.json()["detail"]


async def test_insights_phase_tracks_current_activity(client):
    emu = ClientEmulator("tracker", "p")
    await emu.register(client)
    await seed_corpus(client, emu, days=10)

    response = await client.get("/api/insights", headers=emu.headers)
    body = response.json()
    assert body["phase"] == "insight"
    assert body["active_days"] == 10
    assert body["days_remaining"] == 0
    assert body["blob"] is None  # nothing computed yet


async def test_recompute_with_no_entries(client):
    emu = ClientEmulator("empty", "p")
    await emu.register(client)
    session_token = await emu.open_processing_session(client)
    response = await client.post(
        "/api/insights/recompute",
        headers={**emu.headers, "X-Processing-Token": session_token},
    )
    assert response.status_code == 400


async def test_plaintext_windows_close_after_recompute(client):
    from app.security.enclave import plaintext_windows

    emu = ClientEmulator("hygiene", "p")
    await emu.register(client)
    await seed_corpus(client, emu, days=31)
    session_token = await emu.open_processing_session(client)
    await client.post(
        "/api/insights/recompute",
        headers={**emu.headers, "X-Processing-Token": session_token},
    )
    assert plaintext_windows() == 0


async def test_insights_blob_is_bound_to_user(client):
    emu = ClientEmulator("bound", "p")
    await emu.register(client)
    await seed_corpus(client, emu, days=35)
    session_token = await emu.open_processing_session(client)
    await client.post(
        "/api/insights/recompute",
        headers={**emu.headers, "X-Processing-Token": session_token},
    )

    raw = await client.get("/api/insights", headers=emu.headers)
    blob = base64.b64decode(raw.json()["blob"])
    with pytest.raises(crypto.TamperError):
        crypto.decrypt(
            emu.data_key, blob, crypto.build_aad("insights", "somebody-else", "patterns")
        )
