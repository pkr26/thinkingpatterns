"""Regression coverage for resuming the manual portal drill after MFA enrollment."""

from __future__ import annotations

import base64
import json
import time
from datetime import date
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from app.models import (
    Consent,
    Entry,
    Insight,
    Measure,
    PairingCode,
    TherapistNote,
    TherapistNoteRevision,
)
from app.security import sharing, totp
from tests.helpers import TherapistEmulator


async def test_gui_seed_resumes_preserves_unrelated_rows_and_repeats(
    sqlite_client, sqlite_app, tmp_path, monkeypatch
):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "e2e_gui"))
    import seed_caseload as drill
    import seed_sensitive_caseload as sensitive

    client = sqlite_client
    db = sqlite_app.state.engine
    sqlite_app.state.settings.auth_rate_limit = 100
    sqlite_app.state.settings.read_rate_limit = 2000
    sqlite_app.state.settings.therapist_sharing_enabled = True
    state = tmp_path / "enrollment.json"
    other = TherapistEmulator("another-clinician", "local-password", "Another clinician")
    await other.register(client)
    # Advance only the authenticator clock between runs, keeping the real
    # enrollment, verification, replay checks and API session handoff.
    timestamp = time.time()
    clock = SimpleNamespace(time=lambda: timestamp)
    monkeypatch.setattr(totp, "time", clock)
    monkeypatch.setattr(drill, "time", clock)

    async def interrupted(*_args, **_kwargs):
        raise RuntimeError("fixture interrupted")

    with monkeypatch.context() as patch:
        patch.setattr(drill, "ensure_note", interrupted)
        with pytest.raises(RuntimeError, match="fixture interrupted"):
            await drill.seed(client, db, state)
    assert state.stat().st_mode & 0o777 == 0o600
    async with db.connect() as conn:
        first_entries = set((await conn.execute(select(Entry.id, Entry.blob))).all())
    assert len(first_entries) == 70

    timestamp += totp.STEP_SECONDS
    await drill.seed(client, db, state)
    timestamp += totp.STEP_SECONDS
    doc, anchor = await drill.clinician(client, db, state)
    carol, added = await drill.patient_fixture(
        client, db, drill.CAROL, drill.CAROL_PW, 70, drill.carol_text, anchor
    )
    assert not added
    other_grant, _ = await drill.grant(client, carol, other)
    unrelated_note = await drill.ensure_note(
        client, doc, carol, "n-unrelated", "A separate manually added note."
    )
    async with db.connect() as conn:
        grant_before = (
            await conn.execute(select(Consent.granted_at).where(Consent.id == other_grant["id"]))
        ).scalar_one()
        note_before = (
            await conn.execute(
                select(TherapistNote.created_at).where(TherapistNote.id == unrelated_note["id"])
            )
        ).scalar_one()

    timestamp += totp.STEP_SECONDS
    gina, _ = await drill.patient_fixture(
        client, db, sensitive.GINA, sensitive.GINA_PW, 70, sensitive.previous_gina_text, anchor
    )
    previous = (await drill.pages(client, "/api/entries", gina.headers))[0]
    cid = previous["client_entry_id"]
    day = date.fromisoformat(previous["entry_date"])
    manual_blob = gina.encrypt_entry("My edited fixture entry.", day, cid, None, 2)
    edited = await client.put(
        f"/api/entries/{cid}",
        headers=gina.headers,
        json={"blob": manual_blob, "entry_date": day.isoformat(), "content_version": 2},
    )
    edited.raise_for_status()
    await sensitive.seed(client, db, state)
    roster = (await client.get("/api/therapist/patients", headers=doc.headers)).json()
    row = next(item for item in roster if item["username"] == sensitive.GINA)
    summary = sharing.unwrap_summary_payload(
        doc.unlock_private_key(),
        row["summary_eph_pub"],
        base64.b64decode(row["summary_blob"]),
        gina.user_id,
        doc.user_id,
    )
    assert json.loads(summary)["sensitive"] is True
    saved = await drill.pages(client, "/api/entries", gina.headers)
    assert next(entry for entry in saved if entry["client_entry_id"] == cid)["blob"] == manual_blob
    models = (Entry, Measure, Consent, Insight, PairingCode, TherapistNote, TherapistNoteRevision)

    async def content():
        async with db.connect() as conn:
            return [set((await conn.execute(select(model.__table__))).all()) for model in models]

    first = await content()
    timestamp += totp.STEP_SECONDS
    await drill.seed(client, db, state)
    timestamp += totp.STEP_SECONDS
    await sensitive.seed(client, db, state)
    assert await content() == first
    assert [len(rows) for rows in first[:3]] == [290, 5, 6]
    assert len(first[-2]) == 7
    assert len(first[-1]) == 1
    async with db.connect() as conn:
        assert first_entries <= set((await conn.execute(select(Entry.id, Entry.blob))).all())
        assert (
            await conn.execute(select(Consent.granted_at).where(Consent.id == other_grant["id"]))
        ).scalar_one() == grant_before
        assert (
            await conn.execute(
                select(TherapistNote.created_at).where(TherapistNote.id == unrelated_note["id"])
            )
        ).scalar_one() == note_before
