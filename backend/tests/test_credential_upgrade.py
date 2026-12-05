"""Real credential flows across KDF and TOTP wrapping changes."""

from __future__ import annotations

import base64
from dataclasses import replace

import pytest

from app.api import auth
from app.config import Settings
from app.models import User
from app.security import envelope, tokens, totp
from tests.helpers import EnvelopeClientEmulator, TherapistEmulator, install_totp_clock


def b64(value: bytes) -> str:
    return base64.b64encode(value).decode("ascii")


async def test_old_and_new_credentials_keep_the_same_public_kdf_schedule(
    client, app, settings, monkeypatch
):
    settings = replace(settings, scrypt_n=2**15, scrypt_legacy_n=None)
    app.state.settings = settings
    old = EnvelopeClientEmulator("first-cost", "different-password")
    await old.register(client)
    old_password_proof = old.auth_key_b64
    recovery_proof = b64(b"r" * 32)
    setup = await client.put(
        "/api/account/recovery",
        headers=old.headers,
        json={
            "password_verifier": old_password_proof,
            "verifier": recovery_proof,
            "wrapped_key": b64(b"w" * envelope.WRAPPED_DATA_KEY_BYTES),
            "scheme": "v2",
        },
    )
    assert setup.status_code == 204, setup.text
    async with app.state.sessionmaker() as session:
        row = await session.get(User, old.user_id)
        assert row.scrypt_verifier_n == row.recovery_verifier_n == 2**15
        # Simulate rows written by the pre-migration release.
        row.scrypt_verifier_n = row.recovery_verifier_n = None
        await session.commit()

    # An unchanged configured factor authenticates untagged prior-release
    # rows without an explicit override.
    assert settings.scrypt_legacy_n == 2**15
    await old.login(client)
    settings.scrypt_n = 2**16
    modern = EnvelopeClientEmulator("second-cost", "different-password")
    await modern.register(client)
    async with app.state.sessionmaker() as session:
        assert (await session.get(User, modern.user_id)).scrypt_verifier_n == 2**16

    original = auth.hash_verifier_off_loop
    calls = []

    async def record_cost(key, salt, limiter=None, n=auth.SCRYPT_N):
        calls.append((len(key), len(salt), n))
        return await original(key, salt, limiter=limiter, n=n)

    monkeypatch.setattr(auth, "hash_verifier_off_loop", record_cost)
    for path, params in (("login", {}), ("recover", {"scheme": "v2"})):
        for username in (old.username, modern.username, "unknown-cost"):
            calls.clear()
            bad = await client.post(
                f"/api/auth/{path}",
                json={"username": username, "verifier": b64(b"x" * 32), **params},
            )
            assert bad.status_code == 401, bad.text
            assert calls == [(32, 16, 2**15), (32, 16, 2**16)]

    await old.login(client)
    await modern.login(client)
    recovered = await client.post(
        "/api/auth/recover",
        json={"username": old.username, "verifier": recovery_proof, "scheme": "v2"},
    )
    assert recovered.status_code == 200, recovered.text
    old.token = recovered.json()["token"]
    processing_token = await old.open_processing_session(client)
    old.rederive("password-after-recovery")
    reset = await client.put(
        "/api/account/recovery/password",
        headers={**old.headers, "X-Processing-Token": processing_token},
        json={
            "proof": recovery_proof,
            "new_salt": old.salt_b64,
            "new_verifier": old.auth_key_b64,
            "wrapped_data_key": old.wrap_for(old.password, old.salt),
        },
    )
    assert reset.status_code == 204, reset.text
    async with app.state.sessionmaker() as session:
        row = await session.get(User, old.user_id)
        assert row.scrypt_verifier_n == 2**16
        assert row.recovery_verifier_n is None
    await old.login(client)
    assert await old.change_password(client, "password-after-password-change") == 204
    await old.login(client)
    settings.scrypt_previous_ns = [2**16]
    settings.scrypt_n = 2**17
    await modern.login(client)


def test_configuration_keeps_scrypt_work_bounded_and_previous_totp_hidden(monkeypatch, tmp_path):
    prior_key_file = tmp_path / "prior-totp"
    prior_key_file.write_text("p" * 32 + "\n")
    monkeypatch.setenv("MINDPATTERN_TOTP_WRAP_PREVIOUS_SECRET_FILE", str(prior_key_file))
    monkeypatch.setenv("MINDPATTERN_SCRYPT_N", "65536")
    monkeypatch.delenv("MINDPATTERN_SCRYPT_LEGACY_N", raising=False)
    assert Settings.from_env().scrypt_legacy_n == 65536
    monkeypatch.delenv("MINDPATTERN_SCRYPT_N")
    monkeypatch.setenv("MINDPATTERN_SCRYPT_LEGACY_N", "65536")
    monkeypatch.setenv("MINDPATTERN_SCRYPT_PREVIOUS_NS", "32768, 262144")
    settings = Settings.from_env()
    assert settings.scrypt_verification_costs == (32768, 65536, 131072, 262144)
    assert settings.totp_wrap_previous_secret == "p" * 32
    assert settings.totp_wrap_previous_secret not in repr(settings)
    with pytest.raises(RuntimeError, match="MINDPATTERN_TOTP_WRAP_PREVIOUS_SECRET"):
        replace(settings, totp_wrap_previous_secret=settings.totp_wrap_secret_explicit or "short")


async def test_planned_totp_wrap_rotation_preserves_authenticator_and_one_use_backup_codes(
    client, app, settings, monkeypatch
):
    totp_clock = install_totp_clock(monkeypatch)
    before = "historical-wrap".ljust(32, "a")
    after = "replacement-wrap".ljust(32, "b")
    settings.totp_wrap_secret_explicit = before
    clinician = TherapistEmulator("wrapped-factor", "different-password")
    await clinician.register(client)
    async with app.state.sessionmaker() as session:
        enrolled = await session.get(User, clinician.user_id)
        assert totp.unwrap_secret(enrolled.totp_secret, before) == clinician.totp_secret
        assert totp.unwrap_secret(enrolled.totp_secret, after) is None

    app.state.settings = replace(
        settings, totp_wrap_secret_explicit=after, totp_wrap_previous_secret=before
    )
    totp_clock.advance_to_next_timestep()
    for code, status in (
        (totp_clock.current_code(clinician.totp_secret), 200),
        (clinician.totp_backup_codes[0], 200),
        (clinician.totp_backup_codes[0], 401),
    ):
        result = await client.post(
            "/api/auth/login",
            json={
                "username": clinician.username,
                "verifier": clinician.auth_key_b64,
                "totp_code": code,
            },
        )
        assert result.status_code == status, result.text
        if status == 200:
            clinician.token = result.json()["token"]
            assert (
                tokens.verify_token(clinician.token, app.state.settings.auth_token_secret)["mfa"]
                is True
            )
        else:
            assert result.json()["code"] == "totp_code_invalid"

    totp_clock.advance_to_next_timestep()
    disabled = await client.post(
        "/api/account/totp/disable",
        headers=clinician.headers,
        json={
            "verifier": clinician.auth_key_b64,
            "code": totp_clock.current_code(clinician.totp_secret),
        },
    )
    assert disabled.status_code == 204, disabled.text
    await clinician.login(client)
    pending = await client.post(
        "/api/account/totp/setup",
        headers=clinician.headers,
        json={"verifier": clinician.auth_key_b64},
    )
    assert pending.status_code == 200, pending.text
    async with app.state.sessionmaker() as session:
        enrolled = await session.get(User, clinician.user_id)
        assert totp.unwrap_secret(enrolled.totp_secret, before) is None
        new_secret = totp.unwrap_secret(enrolled.totp_secret, after)
        assert new_secret is not None
    enabled = await client.post(
        "/api/account/totp/enable",
        headers=clinician.headers,
        json={"verifier": clinician.auth_key_b64, "code": totp_clock.current_code(new_secret)},
    )
    assert enabled.status_code == 200, enabled.text
    app.state.settings = replace(app.state.settings, totp_wrap_previous_secret="")
    post_rotation = await client.post(
        "/api/auth/login",
        json={
            "username": clinician.username,
            "verifier": clinician.auth_key_b64,
            "totp_code": enabled.json()["backup_codes"][0],
        },
    )
    assert post_rotation.status_code == 200, post_rotation.text
