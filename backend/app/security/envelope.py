"""Reference implementation of the v2 client data-key envelope. The client uses its
password-derived wrapping key to seal the account's current data key, binding the
username and canonical KDF parameters in authenticated data.
"""

from __future__ import annotations

import json

from .crypto import KEY_SIZE, NONCE_SIZE, TamperError, decrypt, encrypt_with_nonce
from .kdf import hkdf_sha256

ENVELOPE_KEK_INFO = b"mindpattern/envelope/v2"
ENVELOPE_CONTEXT = "envelope"
#: nonce(12) + ct(32) + tag(16): the wrapped 32-byte data key's exact size.
WRAPPED_DATA_KEY_BYTES = NONCE_SIZE + KEY_SIZE + 16


def envelope_kek(password_derived_key: bytes, salt: bytes) -> bytes:
    """KEK = HKDF-SHA256(password-derived key, salt, "mindpattern/envelope/v2").

    ``password_derived_key`` is whatever the account's kdf_params produce
    from the password (PBKDF2 master key today; an Argon2id hash when a
    client adopts that blob). Reusing the ACCOUNT salt (not a fresh one)
    is deliberate: the salt already travels to the client pre-login via
    POST /auth/salt, so the envelope needs no additional hand-off, and
    the HKDF info label domain-separates the KEK from the auth/data labels
    derived over the same salt.
    """
    if len(password_derived_key) < 16:
        raise ValueError("password-derived key material must be at least 16 bytes")
    return hkdf_sha256(password_derived_key, salt=salt, info=ENVELOPE_KEK_INFO, length=32)


def envelope_aad(username: str, kdf_params: dict[str, int | str]) -> bytes:
    """Serialize the canonical authenticated data for the key wrap. The field order,
    username spelling and parameter encoding are part of the wire format.
    """
    payload = {
        "context": ENVELOPE_CONTEXT,
        "kdf_params": kdf_params,
        "username": username,
    }
    return json.dumps(payload, separators=(",", ":"), ensure_ascii=True).encode("utf-8")


def wrap_data_key(
    data_key: bytes,
    *,
    kek: bytes,
    username: str,
    kdf_params: dict[str, int | str],
    nonce: bytes,
) -> bytes:
    """Wrap the random data key under the password-derived KEK.

    The nonce is a REQUIRED argument: the server never wraps in a request
    path (it cannot build the KEK), so every caller is vector/test code
    and deterministic output is the point — mirroring
    crypto.encrypt_with_nonce's unmistakable fixed-nonce discipline.
    """
    if len(data_key) != KEY_SIZE:
        raise ValueError(f"data_key must be {KEY_SIZE} bytes")
    if len(kek) != KEY_SIZE:
        raise ValueError(f"kek must be {KEY_SIZE} bytes")
    return encrypt_with_nonce(kek, data_key, envelope_aad(username, kdf_params), nonce)


def unwrap_data_key(
    wrapped: bytes,
    *,
    kek: bytes,
    username: str,
    kdf_params: dict[str, int | str],
) -> bytes:
    """Verify + open the envelope; TamperError on any mismatch.

    Raises ValueError (not TamperError) for a structurally impossible blob
    so callers can distinguish "not an envelope" from "wrong password /
    tampered bytes" — a wrong password produces TamperError, exactly like
    every other GCM surface in this package.
    """
    if len(wrapped) != WRAPPED_DATA_KEY_BYTES:
        raise ValueError(f"wrapped data key must be exactly {WRAPPED_DATA_KEY_BYTES} bytes")
    if len(kek) != KEY_SIZE:
        raise ValueError(f"kek must be {KEY_SIZE} bytes")
    return decrypt(kek, wrapped, envelope_aad(username, kdf_params))


__all__ = [
    "ENVELOPE_CONTEXT",
    "ENVELOPE_KEK_INFO",
    "TamperError",
    "WRAPPED_DATA_KEY_BYTES",
    "envelope_aad",
    "envelope_kek",
    "unwrap_data_key",
    "wrap_data_key",
]
