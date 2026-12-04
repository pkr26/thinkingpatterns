"""Test retention of immutable revisions when an encrypted note changes."""

from __future__ import annotations

import base64
import json

from sqlalchemy import update

from app.models import User
from app.security import crypto
from tests.helpers import ClientEmulator, TherapistEmulator

TODAY_TEXT = "session note v1"
REVISED_TEXT = "session note v2, corrected date"


async def _shared_note(client) -> tuple[TherapistEmulator, ClientEmulator, dict]:
    therapist = TherapistEmulator("notehist-th", "deep-password")
    await therapist.register(client)
    patient = ClientEmulator("notehist-p", "deep-password")
    await patient.register(client)
    code = await therapist.create_pairing_code(client)
    lookup = await patient.pairing_lookup(client, code)
    granted = await patient.grant_consent(
        client, code, lookup["body"]["wrap_pub_key"], lookup["body"]["therapist_id"]
    )
    assert granted["status"] == 201, granted
    created = await client.post(
        f"/api/therapist/patients/{patient.user_id}/notes",
        headers=therapist.headers,
        json={
            "client_note_id": "nh-1",
            "blob": therapist.encrypt_note(patient, "nh-1", TODAY_TEXT),
        },
    )
    assert created.status_code == 201, created.text
    return therapist, patient, created.json()


async def test_legacy_note_rejects_an_incorrect_explicit_custody_version(client):
    therapist, patient, note = await _shared_note(client)
    path = f"/api/therapist/notes/{note['id']}"
    edit = {
        "base_version": note["version"],
        "blob": therapist.encrypt_note(patient, "nh-1", REVISED_TEXT),
    }
    refused = await client.patch(
        path, headers=therapist.headers, json={**edit, "custody_version": 1}
    )
    assert refused.status_code == 409
    assert refused.json()["code"] == "version_conflict"
    history = await client.get(f"{path}/revisions", headers=therapist.headers)
    assert history.json() == []

    # The refused request left the original version available for an ordinary edit.
    updated = await client.patch(
        path, headers=therapist.headers, json={**edit, "custody_version": 0}
    )
    assert updated.status_code == 200
    assert updated.json()["version"] == note["version"] + 1


async def test_update_preserves_the_superseded_text(client):
    therapist, patient, note = await _shared_note(client)
    updated = await client.patch(
        f"/api/therapist/notes/{note['id']}",
        headers=therapist.headers,
        json={
            "blob": therapist.encrypt_note(patient, "nh-1", REVISED_TEXT),
            "base_version": 1,  # item 15: the create response's version
        },
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["version"] == 2, "a changing edit advances the version"

    revisions = await client.get(
        f"/api/therapist/notes/{note['id']}/revisions", headers=therapist.headers
    )
    assert revisions.status_code == 200, revisions.text
    rows = revisions.json()
    assert len(rows) == 1
    # The revision decrypts with the SAME AAD to the ORIGINAL text.
    aad = crypto.build_aad("note", therapist.user_id or "", patient.user_id or "", "nh-1")
    plain = crypto.decrypt(therapist.notes_key, base64.b64decode(rows[0]["blob"]), aad)
    assert json.loads(plain.decode("utf-8"))["text"] == TODAY_TEXT
    # The live note carries the new text.
    notes = await client.get(
        f"/api/therapist/patients/{patient.user_id}/notes", headers=therapist.headers
    )
    live = base64.b64decode(notes.json()[0]["blob"])
    assert (
        json.loads(crypto.decrypt(therapist.notes_key, live, aad).decode())["text"] == REVISED_TEXT
    )


async def test_no_change_no_revision(client):
    therapist, patient, note = await _shared_note(client)
    # Byte-identical blob (fresh GCM nonces make same-text re-encryption
    # differ bytewise — the server's change test is byte-level, as it
    # must be: it cannot read the plaintext).
    same = await client.patch(
        f"/api/therapist/notes/{note['id']}",
        headers=therapist.headers,
        json={"blob": note["blob"], "base_version": 1},
    )
    assert same.status_code == 200
    assert same.json()["version"] == 1, "a byte-identical retry keeps the version"
    revisions = await client.get(
        f"/api/therapist/notes/{note['id']}/revisions", headers=therapist.headers
    )
    assert revisions.json() == []


async def test_changing_retry_conflicts_and_patch_preserves_history(client):
    # A create retry may acknowledge only the ciphertext already stored for that pattern.
    therapist, patient, note = await _shared_note(client)
    aad = crypto.build_aad("note", therapist.user_id or "", patient.user_id or "", "nh-1")

    # CHANGING retry -> 409, the live note is untouched, no revision.
    changed = await client.post(
        f"/api/therapist/patients/{patient.user_id}/notes",
        headers=therapist.headers,
        json={
            "client_note_id": "nh-1",
            "blob": therapist.encrypt_note(patient, "nh-1", REVISED_TEXT),
        },
    )
    assert changed.status_code == 409, changed.text
    assert changed.json()["code"] == "version_conflict"
    revisions = await client.get(
        f"/api/therapist/notes/{note['id']}/revisions", headers=therapist.headers
    )
    assert revisions.status_code == 200, revisions.text
    assert len(revisions.json()) == 0
    notes = await client.get(
        f"/api/therapist/patients/{patient.user_id}/notes", headers=therapist.headers
    )
    live = base64.b64decode(notes.json()[0]["blob"])
    assert json.loads(crypto.decrypt(therapist.notes_key, live, aad).decode())["text"] == TODAY_TEXT

    # The edit flows through PATCH with a base_version: superseded text
    # preserved as a revision, live text advanced.
    patched = await client.patch(
        f"/api/therapist/notes/{note['id']}",
        headers=therapist.headers,
        json={
            "blob": therapist.encrypt_note(patient, "nh-1", REVISED_TEXT),
            "base_version": note["version"],
        },
    )
    assert patched.status_code == 200, patched.text
    revisions = await client.get(
        f"/api/therapist/notes/{note['id']}/revisions", headers=therapist.headers
    )
    rows = revisions.json()
    assert len(rows) == 1
    plain = crypto.decrypt(therapist.notes_key, base64.b64decode(rows[0]["blob"]), aad)
    assert json.loads(plain.decode("utf-8"))["text"] == TODAY_TEXT

    # A byte-identical POST replay (the genuine offline-queue retry) still
    # succeeds idempotently and writes NO revision.
    replay = await client.post(
        f"/api/therapist/patients/{patient.user_id}/notes",
        headers=therapist.headers,
        json={
            "client_note_id": "nh-1",
            "blob": patched.json()["blob"],
        },
    )
    assert replay.status_code == 201
    revisions = await client.get(
        f"/api/therapist/notes/{note['id']}/revisions", headers=therapist.headers
    )
    assert len(revisions.json()) == 1


async def test_revisions_are_ownership_scoped(client):
    therapist, _, note = await _shared_note(client)
    stranger = TherapistEmulator("notehist-other", "deep-password")
    await stranger.register(client)
    denied = await client.get(
        f"/api/therapist/notes/{note['id']}/revisions", headers=stranger.headers
    )
    assert denied.status_code == 404


async def test_deleting_a_note_cascades_its_revisions(client, app):
    from sqlalchemy import select

    from app.models import TherapistNoteRevision

    therapist, patient, note = await _shared_note(client)
    updated = await client.patch(
        f"/api/therapist/notes/{note['id']}",
        headers=therapist.headers,
        json={
            "blob": therapist.encrypt_note(patient, "nh-1", REVISED_TEXT),
            "base_version": 1,
        },
    )
    assert updated.status_code == 200
    deleted = await client.delete(f"/api/therapist/notes/{note['id']}", headers=therapist.headers)
    assert deleted.status_code == 204
    # Item 23: the delete echoes the post-delete snapshot marker so a paged
    # client can resume without an extra GET.
    assert "X-Notes-Revision" in deleted.headers
    async with app.state.sessionmaker() as session:
        remaining = (await session.execute(select(TherapistNoteRevision.id))).scalars().all()
    assert remaining == []


async def test_retired_patient_note_update_hides_version_validation(client, app):
    therapist, patient, note = await _shared_note(client)
    url = f"/api/therapist/notes/{note['id']}"
    body = {"blob": note["blob"]}
    active = await client.patch(url, headers=therapist.headers, json=body)
    assert active.status_code == 400, active.text
    assert active.json()["code"] == "version_required"
    async with app.state.sessionmaker() as session:
        await session.execute(
            update(User).where(User.id == patient.user_id).values(is_active=False)
        )
        await session.commit()
    retired = await client.patch(url, headers=therapist.headers, json=body)
    assert retired.status_code == 404, retired.text
    assert retired.json()["code"] == "not_found"
