"""Therapist credential, sharing identity, and session lifecycle contracts."""

from __future__ import annotations

import base64
import os
import uuid

from sqlalchemy import select

from app.models import AccessLog, Consent, User
from app.security import crypto, sharing as sharing_crypto
from tests.helpers import ClientEmulator, TherapistEmulator, patient_wrap_for


async def _grant(client, patient: ClientEmulator, therapist: TherapistEmulator) -> str:
    code = await therapist.create_pairing_code(client)
    lookup = await patient.pairing_lookup(client, code)
    granted = await patient.grant_consent(
        client, code, lookup["body"]["wrap_pub_key"], lookup["body"]["therapist_id"]
    )
    assert granted["status"] == 201, granted
    return granted["body"]["id"]


async def test_therapist_rotates_password_credential(client):
    old = TherapistEmulator("ther-rot", "original-deep-password")
    await old.register(client)
    successor = TherapistEmulator("ther-rot", "brand-new-password")
    response = await client.put(
        "/api/therapist/password",
        headers=old.headers,
        json={
            "verifier": old.auth_key_b64,
            "new_salt": successor.salt_b64,
            "new_verifier": successor.auth_key_b64,
            "operation_id": str(uuid.uuid4()),
            "expected_custody_version": 0,
            "custody_version": 1,
            "notes_keyring_blob": base64.b64encode(os.urandom(60)).decode(),
            "wrap_pub_key": old.wrap_pub_key,
            "wrap_key_blob": base64.b64encode(
                crypto.encrypt(
                    successor.wrap_kek,
                    old._pkcs8(),
                    crypto.build_aad(sharing_crypto.THERAPIST_KEY_CONTEXT, old.username),
                )
            ).decode(),
        },
    )
    assert response.status_code == 204, response.text
    # The epoch bump retires every bearer issued under the old credential.
    stale = await client.get("/api/therapist/me", headers=old.headers)
    assert stale.status_code == 401
    # The new password is the login credential now; password rotation
    # deliberately preserves the enrolled second factor and recovery codes.
    successor.totp_secret = old.totp_secret
    successor.totp_backup_codes = old.totp_backup_codes
    await successor.login(client)


async def test_therapist_credential_rotation_rejects_wrong_verifier(client):
    emu = TherapistEmulator("ther-rot-bad", "original-deep-password")
    await emu.register(client)
    impostor = TherapistEmulator("ther-rot-bad", "wrong-password")
    response = await client.put(
        "/api/therapist/password",
        headers=emu.headers,
        json={
            "verifier": impostor.auth_key_b64,
            "new_salt": impostor.salt_b64,
            "new_verifier": impostor.auth_key_b64,
            "operation_id": str(uuid.uuid4()),
            "expected_custody_version": 0,
            "custody_version": 1,
            "notes_keyring_blob": base64.b64encode(os.urandom(60)).decode(),
            "wrap_pub_key": emu.wrap_pub_key,
            "wrap_key_blob": impostor.wrap_key_blob_b64(),
        },
    )
    assert response.status_code == 403
    assert response.json()["code"] == "verification_failed"
    # Nothing changed: the original credential still logs in.
    await emu.login(client)


async def test_wrap_key_rotation_retires_old_sessions_and_grants_then_patient_repairs(client, app):
    therapist = TherapistEmulator("ther-wrap", "deep-password")
    await therapist.register(client)
    sibling_headers = therapist.headers
    await therapist.login(client)
    initiating_headers = therapist.headers
    assert sibling_headers != initiating_headers
    patient = ClientEmulator("ther-wrap-pat", "deep-password")
    await patient.register(client)
    consent_id = await _grant(client, patient, therapist)
    assert therapist.user_id
    other = TherapistEmulator("ther-wrap-unrelated", "deep-password")
    await other.register(client)
    pending_code = await therapist.create_pairing_code(client)
    unrelated_code = await other.create_pairing_code(client)
    async with app.state.sessionmaker() as session:
        epoch = await session.scalar(select(User.token_epoch).where(User.id == therapist.user_id))
        assert epoch is not None

    # A genuinely fresh keypair: same username (the blob's AAD binds it),
    # new P-256 material, blob wrapped under the CURRENT password KEK.
    successor = TherapistEmulator("ther-wrap", "deep-password")
    successor.wrap_kek = therapist.wrap_kek
    notes_keyring = base64.b64encode(os.urandom(60)).decode()
    custody = await client.put(
        "/api/therapist/custody",
        headers=therapist.headers,
        json={
            "verifier": therapist.auth_key_b64,
            "operation_id": str(uuid.uuid4()),
            "expected_custody_version": 0,
            "custody_version": 1,
            "notes_keyring_blob": notes_keyring,
        },
    )
    assert custody.status_code == 204, custody.text
    rotation_headers = {**initiating_headers, "X-Account-Verifier": therapist.auth_key_b64}

    repaired_blob = therapist.wrap_key_blob_b64()
    repair = await client.put(
        "/api/v1/therapist/wrap-key",
        headers=rotation_headers,
        json={
            "wrap_pub_key": therapist.wrap_pub_key,
            "wrap_key_blob": repaired_blob,
            "expected_custody_version": 1,
        },
    )
    assert repair.status_code == 204, repair.text
    for headers in (initiating_headers, sibling_headers):
        me = await client.get("/api/v1/therapist/me", headers=headers)
        assert me.status_code == 200, me.text
        assert me.json()["wrap_key_blob"] == repaired_blob
    active = await client.get("/api/v1/consents", headers=patient.headers)
    assert active.status_code == 200, active.text
    assert active.json()[0]["status"] == "active"

    rotation = await client.put(
        "/api/therapist/wrap-key",
        headers=rotation_headers,
        json={
            "wrap_pub_key": successor.wrap_pub_key,
            "wrap_key_blob": successor.wrap_key_blob_b64(),
            "expected_custody_version": 1,
        },
    )
    assert rotation.status_code == 204, rotation.text

    assert (await patient.pairing_lookup(client, pending_code))["status"] == 404
    unrelated = await patient.pairing_lookup(client, unrelated_code)
    assert unrelated["status"] == 200
    assert unrelated["body"]["therapist_id"] == other.user_id
    async with app.state.sessionmaker() as session:
        current = await session.scalar(select(User.token_epoch).where(User.id == therapist.user_id))
        assert current == epoch + 1

    for prefix, headers in (("/api", initiating_headers), ("/api/v1", sibling_headers)):
        retired = await client.get(f"{prefix}/therapist/me", headers=headers)
        assert retired.status_code == 401, retired.text

    # A new session uses the same credential and receives the new identity.
    await therapist.login(client)
    me = await client.get("/api/therapist/me", headers=therapist.headers)
    assert me.status_code == 200, me.text
    assert me.json()["wrap_pub_key"] == successor.wrap_pub_key
    assert me.json()["notes_keyring_blob"] == notes_keyring
    successor.stored_key_blob_b64 = me.json()["wrap_key_blob"]

    # The patient sees the replacement public key and must share again.
    consents = await client.get("/api/consents", headers=patient.headers)
    assert consents.status_code == 200
    out = consents.json()[0]
    assert out["id"] == consent_id
    assert out["status"] == "revoked"
    assert out["therapist_wrap_pub_key"] == successor.wrap_pub_key
    wrap = patient_wrap_for(patient, successor.wrap_pub_key, therapist.user_id)
    # Replacing a compromised identity retires every old grant. A new
    # explicit pairing consent is required, and preserves the pair's row ID.
    from app.api.consents import SHARING_DISCLOSURE_VERSION

    code = await therapist.create_pairing_code(client)
    rewrapped = await client.post(
        "/api/consents",
        headers={**patient.headers, "X-Account-Verifier": patient.auth_key_b64},
        json={"code": code, **wrap, "disclosure": SHARING_DISCLOSURE_VERSION},
    )
    assert rewrapped.status_code == 201, rewrapped.text
    assert rewrapped.json()["id"] == consent_id

    # The stored grant now wraps to the new public half, and the SUCCESSOR's
    # private key (the post-rotation material) unwraps the patient's data key.
    async with app.state.sessionmaker() as session:
        row = (
            (await session.execute(select(Consent).where(Consent.id == consent_id))).scalars().one()
        )
        assert row.ephemeral_pub == wrap["ephemeral_pub"]
        audit_seen = await session.execute(
            select(AccessLog).where(
                AccessLog.actor_id == therapist.user_id,
                AccessLog.action == "wrap_key_rotate",
            )
        )
        assert len(audit_seen.scalars().all()) == 2, "both changes must be audit-logged"
    # The successor emulator carries the SAME account identity (the
    # unwrap's AAD binds therapist_id) with the NEW key material.
    successor.user_id = therapist.user_id
    data_key = successor.unwrap_patient_data_key(
        patient, wrap["ephemeral_pub"], wrap["wrapped_key"]
    )
    assert data_key == patient.data_key


async def test_wrap_key_rotation_requires_the_current_verifier(client):
    emu = TherapistEmulator("ther-wrap-g", "deep-password")
    await emu.register(client)
    successor = TherapistEmulator("ther-wrap-g", "deep-password")
    body = {
        "wrap_pub_key": successor.wrap_pub_key,
        "wrap_key_blob": successor.wrap_key_blob_b64(),
    }
    missing = await client.put("/api/therapist/wrap-key", headers=emu.headers, json=body)
    assert missing.status_code == 422
    assert missing.json() == {
        "code": "validation_error",
        "detail": "account verifier required (X-Account-Verifier header)",
    }
    impostor = TherapistEmulator("ther-wrap-g", "wrong-password")
    wrong = await client.put(
        "/api/therapist/wrap-key",
        headers={**emu.headers, "X-Account-Verifier": impostor.auth_key_b64},
        json=body,
    )
    assert wrong.status_code == 403
    assert wrong.json()["code"] == "verification_failed"
    # A stolen bearer alone changed nothing.
    me = await client.get("/api/therapist/me", headers=emu.headers)
    assert me.json()["wrap_pub_key"] == emu.wrap_pub_key


async def test_wrap_key_rotation_rejects_patient_tokens_and_bad_keys(client):
    patient = ClientEmulator("ther-wrap-p", "deep-password")
    await patient.register(client)
    material = TherapistEmulator("any", "deep-password")
    forbidden = await client.put(
        "/api/therapist/wrap-key",
        headers={**patient.headers, "X-Account-Verifier": patient.auth_key_b64},
        json={
            "wrap_pub_key": material.wrap_pub_key,
            "wrap_key_blob": material.wrap_key_blob_b64(),
        },
    )
    assert forbidden.status_code == 403
    assert forbidden.json()["code"] == "forbidden"

    therapist = TherapistEmulator("ther-wrap-bad", "deep-password")
    await therapist.register(client)
    invalid = await client.put(
        "/api/therapist/wrap-key",
        headers={**therapist.headers, "X-Account-Verifier": therapist.auth_key_b64},
        json={
            "wrap_pub_key": "not-a-spki-key",
            "wrap_key_blob": material.wrap_key_blob_b64(),
        },
    )
    assert invalid.status_code == 422
    assert invalid.json()["code"] == "validation_error"


async def test_wrap_key_rotation_rechecks_account_after_concurrent_deletion(
    client, app, monkeypatch
):
    """A valid request can finish proof before another request erases its owner."""
    import asyncio

    from httpx import ASGITransport, AsyncClient

    from app.api import therapist as therapist_api
    from app.models import User

    therapist = TherapistEmulator("wrap-delete-race", "deep-password")
    await therapist.register(client)
    successor = TherapistEmulator(therapist.username, "deep-password")
    custody = await client.put(
        "/api/therapist/custody",
        headers=therapist.headers,
        json={
            "verifier": therapist.auth_key_b64,
            "operation_id": str(uuid.uuid4()),
            "expected_custody_version": 0,
            "custody_version": 1,
            "notes_keyring_blob": base64.b64encode(os.urandom(60)).decode(),
        },
    )
    assert custody.status_code == 204
    proved = asyncio.Event()
    resume = asyncio.Event()
    original_proof = therapist_api._require_verifier

    async def pause_rotation_after_real_proof(user, verifier, request, session):
        await original_proof(user, verifier, request, session)
        if request.url.path.endswith("/therapist/wrap-key"):
            # Release the read transaction while the competing request owns
            # the real lifecycle fence and commits logical deletion.
            await session.commit()
            proved.set()
            await resume.wait()

    monkeypatch.setattr(therapist_api, "_require_verifier", pause_rotation_after_real_proof)
    headers = {**therapist.headers, "X-Account-Verifier": therapist.auth_key_b64}
    async with AsyncClient(
        transport=ASGITransport(app=app, raise_app_exceptions=False), base_url="http://testserver"
    ) as http:
        pending = asyncio.create_task(
            http.put(
                "/api/therapist/wrap-key",
                headers=headers,
                json={
                    "wrap_pub_key": successor.wrap_pub_key,
                    "wrap_key_blob": successor.wrap_key_blob_b64(),
                    "expected_custody_version": 1,
                },
            )
        )
        try:
            await asyncio.wait_for(proved.wait(), timeout=10)
            deleted = await client.delete("/api/therapist/account", headers=headers)
            assert deleted.status_code == 204, deleted.text
        finally:
            resume.set()
        result = await pending
    assert result.status_code == 404, result.text
    assert result.json()["code"] == "not_found"
    async with app.state.sessionmaker() as session:
        owner = await session.get(User, therapist.user_id)
        assert owner is None or (not owner.is_active and owner.wrap_pub_key is None)
        rotations = await session.scalar(
            select(AccessLog.id).where(
                AccessLog.actor_id == therapist.user_id, AccessLog.action == "wrap_key_rotate"
            )
        )
        assert rotations is None
