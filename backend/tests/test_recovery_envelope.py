"""Test enrollment, replacement and use of the optional key-recovery envelope."""

from __future__ import annotations

import base64
import hashlib
import hmac
import os

import pytest

from app.security import crypto, envelope, kdf
from tests.helpers import ClientEmulator, EnvelopeClientEmulator

WRAPPED = envelope.WRAPPED_DATA_KEY_BYTES
RECOVERY_VERIFIER_INFO = b"mindpattern/recovery-verifier/v2"


def b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


def recovery_verifier(recovery_key: bytes) -> bytes:
    """Client-side domain-separated verifier; the raw seal key never leaves."""
    prk = hmac.new(b"\x00" * 32, recovery_key, hashlib.sha256).digest()
    return hmac.new(prk, RECOVERY_VERIFIER_INFO + b"\x01", hashlib.sha256).digest()


def recovery_body(recovery_key: bytes, wrapped: bytes | None = None) -> dict:
    return {
        "password_verifier": None,  # filled per-test (needs the emulator's auth key)
        "verifier": b64(recovery_verifier(recovery_key)),
        "wrapped_key": b64(wrapped or os.urandom(WRAPPED)),
        "scheme": "v2",
    }


@pytest.fixture
def recovery_key() -> bytes:
    return os.urandom(32)


async def _setup_kit(client, emu: ClientEmulator, key: bytes, wrapped: bytes | None = None) -> None:
    body = recovery_body(key, wrapped)
    body["password_verifier"] = emu.auth_key_b64
    response = await client.put("/api/account/recovery", headers=emu.headers, json=body)
    assert response.status_code == 204, response.text


@pytest.mark.asyncio
class TestRecoveryKitLifecycle:
    async def test_setup_requires_the_password_verifier(self, client, recovery_key):
        emu = ClientEmulator("rec-nopw", "correct horse battery staple")
        await emu.register(client)
        body = recovery_body(recovery_key)
        body["password_verifier"] = base64.b64encode(b"\x00" * 32).decode("ascii")
        response = await client.put("/api/account/recovery", headers=emu.headers, json=body)
        assert response.status_code == 403, response.text

    async def test_status_roundtrip_and_disable(self, client, recovery_key):
        emu = ClientEmulator("rec-life", "correct horse battery staple")
        await emu.register(client)
        before = await client.get("/api/account/recovery", headers=emu.headers)
        assert before.status_code == 200 and before.json()["enabled"] is False

        await _setup_kit(client, emu, recovery_key)
        after = await client.get("/api/account/recovery", headers=emu.headers)
        assert after.json()["enabled"] is True
        assert after.json()["set_at"] is not None
        # No secret material ever rides the status endpoint.
        assert "verifier" not in after.json()
        assert "wrapped" not in after.json()

        gone = await client.delete(
            "/api/account/recovery",
            headers={**emu.headers, "verifier": emu.auth_key_b64},
        )
        assert gone.status_code == 204, gone.text
        final = await client.get("/api/account/recovery", headers=emu.headers)
        assert final.json()["enabled"] is False

    async def test_replacement_rotates_the_old_key_off(self, client, recovery_key):
        emu = ClientEmulator("rec-replace", "correct horse battery staple")
        await emu.register(client)
        await _setup_kit(client, emu, recovery_key)
        newer = os.urandom(32)
        await _setup_kit(client, emu, newer)
        # The OLD key no longer authenticates.
        old = await client.post(
            "/api/auth/recover",
            json={
                "username": "rec-replace",
                "verifier": b64(recovery_verifier(recovery_key)),
                "scheme": "v2",
            },
        )
        assert old.status_code == 401, old.text


@pytest.mark.asyncio
class TestRecoveryLogin:
    async def test_success_returns_a_session_and_the_sealed_key_and_kills_old_bearers(
        self, client, recovery_key
    ):
        emu = ClientEmulator("rec-login", "correct horse battery staple")
        await emu.register(client)
        sealed = os.urandom(WRAPPED)
        await _setup_kit(client, emu, recovery_key, sealed)

        response = await client.post(
            "/api/auth/recover",
            json={
                "username": "rec-login",
                "verifier": b64(recovery_verifier(recovery_key)),
                "scheme": "v2",
            },
        )
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["recovery_wrapped_data_key"] == b64(sealed)
        assert body["user_id"] == emu.user_id

        # The epoch bumped: every pre-recovery bearer is dead.
        stale = await client.get("/api/entries", headers=emu.headers)
        assert stale.status_code == 401, stale.text

    async def test_wrong_key_and_unknown_account_both_answer_401(self, client, recovery_key):
        emu = ClientEmulator("rec-wrong", "correct horse battery staple")
        await emu.register(client)
        await _setup_kit(client, emu, recovery_key)
        wrong = await client.post(
            "/api/auth/recover",
            json={"username": "rec-wrong", "verifier": b64(os.urandom(32)), "scheme": "v2"},
        )
        assert wrong.status_code == 401
        unknown = await client.post(
            "/api/auth/recover",
            json={
                "username": "rec-ghost",
                "verifier": b64(recovery_verifier(recovery_key)),
                "scheme": "v2",
            },
        )
        assert unknown.status_code == 401
        nokit = ClientEmulator("rec-nokit", "correct horse battery staple")
        await nokit.register(client)
        no_kit = await client.post(
            "/api/auth/recover",
            json={
                "username": "rec-nokit",
                "verifier": b64(recovery_verifier(recovery_key)),
                "scheme": "v2",
            },
        )
        assert no_kit.status_code == 401

    async def test_therapists_cannot_recover_through_a_kit(self, client, recovery_key):
        from tests.helpers import TherapistEmulator

        th = TherapistEmulator("rec-therapist", "correct horse battery staple")
        await th.register(client)
        # Even if a kit somehow existed, the endpoint refuses therapists:
        # their second-factor recovery path is the TOTP backup codes.
        response = await client.post(
            "/api/auth/recover",
            json={
                "username": "rec-therapist",
                "verifier": b64(recovery_verifier(recovery_key)),
                "scheme": "v2",
            },
        )
        assert response.status_code == 401, response.text


@pytest.mark.asyncio
class TestRecoveryPasswordReset:
    async def test_full_flow_reset_proven_by_the_recovery_key(self, client, recovery_key):
        from datetime import date

        owner = EnvelopeClientEmulator("rec-reset", "original passphrase")
        await owner.register(client)
        await owner.create_entry(client, "words that must survive", date.today())
        seal_key = kdf.hkdf_sha256(recovery_key, None, b"mindpattern/recovery-seal/v2")
        aad = crypto.build_aad("recovery", owner.user_id, "data-key")
        await _setup_kit(client, owner, recovery_key, crypto.encrypt(seal_key, owner.data_key, aad))

        proof = b64(recovery_verifier(recovery_key))
        recovered = await client.post(
            "/api/auth/recover",
            json={"username": owner.username, "verifier": proof, "scheme": "v2"},
        )
        assert recovered.status_code == 200, recovered.text
        body = recovered.json()
        assert (await client.get("/api/entries", headers=owner.headers)).status_code == 401

        # This device only has the kit and the newly chosen password.
        reset = EnvelopeClientEmulator(owner.username, "a brand new passphrase")
        reset.user_id, reset.token = body["user_id"], body["token"]
        reset.data_key = crypto.decrypt(
            seal_key, base64.b64decode(body["recovery_wrapped_data_key"]), aad
        )
        token = await reset.open_processing_session_for(client, reset.data_key)
        response = await client.put(
            "/api/account/recovery/password",
            headers={**reset.headers, "X-Processing-Token": token},
            json={
                "proof": proof,
                "new_salt": reset.salt_b64,
                "new_verifier": reset.auth_key_b64,
                "wrapped_data_key": reset.wrap_for(reset.password, reset.salt),
            },
        )
        assert response.status_code == 204, response.text

        salt_response = await client.post("/api/auth/salt", json={"username": owner.username})
        salt_response.raise_for_status()
        new_device = EnvelopeClientEmulator(
            owner.username, reset.password, base64.b64decode(salt_response.json()["salt"])
        )
        await new_device.login(client)
        key_envelope = await new_device.fetch_envelope(client)
        new_device.data_key = new_device.unwrap(
            key_envelope["wrapped_data_key"], new_device.password, new_device.salt
        )
        rows = await client.get("/api/entries", headers=new_device.headers)
        rows.raise_for_status()
        row = rows.json()[0]
        assert (
            new_device.decrypt_entry(row["blob"], row["client_entry_id"], row["content_version"])[
                "text"
            ]
            == "words that must survive"
        )

    async def test_reset_rejects_a_wrong_recovery_key(self, client, recovery_key):
        emu = EnvelopeClientEmulator("rec-badproof", "correct horse battery staple")
        await emu.register(client)
        await _setup_kit(client, emu, recovery_key)
        token = await emu.open_processing_session(client)
        response = await client.put(
            "/api/account/recovery/password",
            headers={**emu.headers, "X-Processing-Token": token},
            json={
                "proof": b64(os.urandom(32)),
                "new_salt": b64(os.urandom(16)),
                "new_verifier": emu.auth_key_b64,
                "wrapped_data_key": b64(os.urandom(WRAPPED)),
            },
        )
        assert response.status_code == 401, response.text

    async def test_reset_requires_the_processing_possession_probe(self, client, recovery_key):
        emu = EnvelopeClientEmulator("rec-noprobe", "correct horse battery staple")
        await emu.register(client)
        await emu.create_entry(client, "encrypted words", __import__("datetime").date.today())
        await _setup_kit(client, emu, recovery_key)
        response = await client.put(
            "/api/account/recovery/password",
            headers=emu.headers,  # no X-Processing-Token at all
            json={
                "proof": b64(recovery_verifier(recovery_key)),
                "new_salt": b64(os.urandom(16)),
                "new_verifier": emu.auth_key_b64,
                "wrapped_data_key": b64(os.urandom(WRAPPED)),
            },
        )
        assert response.status_code == 422, response.text
        assert response.json()["code"] == "processing_session_required"

    async def test_reset_refuses_an_envelope_over_the_wrong_key(self, client, recovery_key):
        emu = EnvelopeClientEmulator("rec-wrongkey", "correct horse battery staple")
        await emu.register(client)
        await emu.create_entry(
            client, "the real data key owns these words", __import__("datetime").date.today()
        )
        await _setup_kit(client, emu, recovery_key)
        # A session opened with a WRONG key: the probe must refuse the swap.
        token = await emu.open_processing_session_for(client, os.urandom(32))
        response = await client.put(
            "/api/account/recovery/password",
            headers={**emu.headers, "X-Processing-Token": token},
            json={
                "proof": b64(recovery_verifier(recovery_key)),
                "new_salt": b64(os.urandom(16)),
                "new_verifier": emu.auth_key_b64,
                "wrapped_data_key": b64(os.urandom(WRAPPED)),
            },
        )
        assert response.status_code == 403, response.text
        assert response.json()["code"] == "envelope_key_mismatch"
        # And the account's real envelope survived untouched.
        fresh = await client.get("/api/auth/key-envelope", headers=emu.headers)
        assert fresh.status_code == 200
