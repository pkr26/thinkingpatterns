"""Verify RFC 6238 authenticator codes for therapist accounts. Use six-digit HMAC-SHA1
codes on thirty-second timesteps. Enrollment secrets are encrypted with a
purpose-specific key. Changing that key requires migrating enrolled secrets or
reenrolling the affected accounts.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import secrets
import struct
import time

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from .kdf import hkdf_sha256

# RFC 6238 parameters — the authenticator-app contract; do not vary.
STEP_SECONDS = 30
DIGITS = 6
SECRET_BYTES = 20  # 160 bits, the RFC-recommended size
# Allow clock drift only into the past, so a future code cannot be used early.
ALLOWED_DRIFT = 1

WRAP_INFO = b"mindpattern/totp-at-rest/v1"
WRAP_PREFIX = "v1:"

# Show recovery codes once at enrollment and retain only keyed digests.
from .sharing import PAIRING_ALPHABET as _CODE_ALPHABET  # noqa: E402

BACKUP_CODE_COUNT = 8
BACKUP_CODE_CHARS = 10


def generate_backup_code() -> str:
    """One recovery code: rejection-sampled from the pairing alphabet so
    every symbol stays equally likely (same modulo-bias reclaim as
    generate_pairing_code; the loop is bounded by fresh os.urandom)."""
    import os

    n = len(_CODE_ALPHABET)
    limit = 256 - (256 % n)
    chars: list[str] = []
    while len(chars) < BACKUP_CODE_CHARS:
        for byte in os.urandom(BACKUP_CODE_CHARS * 2):
            if byte < limit:
                chars.append(_CODE_ALPHABET[byte % n])
                if len(chars) == BACKUP_CODE_CHARS:
                    break
    return "".join(chars)


def generate_secret() -> tuple[bytes, str]:
    """A fresh secret: raw bytes plus the base32 form authenticators take."""
    raw = secrets.token_bytes(SECRET_BYTES)
    return raw, base64.b32encode(raw).decode("ascii").rstrip("=")


def _code_for_counter(secret: bytes, counter: int) -> str:
    digest = hmac.new(secret, struct.pack(">Q", counter), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    value = (struct.unpack(">I", digest[offset : offset + 4])[0] & 0x7FFFFFFF) % (10**DIGITS)
    return f"{value:0{DIGITS}d}"


def verify_code(
    secret: bytes, code: str, *, at: float | None = None, drift: int = ALLOWED_DRIFT
) -> int | None:
    """Return the matched timestep counter, or None for a wrong code.

    The caller persists the matched counter and must reject any later code
    whose counter is not strictly greater — a valid code is a bearer proof
    and must not be replayable inside the drift window.
    """
    if at is None:
        at = time.time()
    normalized = code.strip()
    # isascii() gates the compare: str.isdigit() is True for non-ASCII
    # decimal digits (Arabic-Indic, superscripts), and hmac.compare_digest
    # raises TypeError on non-ASCII strings — a user with a non-Latin
    # numeric keypad could 500 the auth path. Same guard as
    # sharing.normalize_pairing_code.
    if len(normalized) != DIGITS or not normalized.isascii() or not normalized.isdigit():
        return None
    current = int(at // STEP_SECONDS)
    # Past-and-current only (see ALLOWED_DRIFT): the upper bound is the
    # CURRENT timestep, never current + drift.
    for candidate in range(current - drift, current + 1):
        expected = _code_for_counter(secret, candidate)
        if hmac.compare_digest(normalized, expected):
            return candidate
    return None


def otpauth_uri(secret_b32: str, username: str, issuer: str = "Fathom") -> str:
    """The manual-enrollment URI (no QR dependency — the portal renders the
    secret and this URI as copyable text)."""
    from urllib.parse import quote

    return (
        f"otpauth://totp/{quote(issuer, safe='')}:{quote(username, safe='')}"
        f"?secret={secret_b32}&issuer={quote(issuer, safe='')}"
        f"&algorithm=SHA1&digits={DIGITS}&period={STEP_SECONDS}"
    )


def _server_key(token_secret: str) -> bytes:
    return hkdf_sha256(token_secret.encode("utf-8"), None, WRAP_INFO)


def wrap_secret(secret: bytes, token_secret: str) -> str:
    nonce = secrets.token_bytes(12)
    sealed = AESGCM(_server_key(token_secret)).encrypt(nonce, secret, b"totp")
    return WRAP_PREFIX + base64.b64encode(nonce + sealed).decode("ascii")


def unwrap_secret(blob: str | None, token_secret: str, previous_secret: str = "") -> bytes | None:
    """None for absent/garbage — callers decide how to fail closed."""
    if not blob or not blob.startswith(WRAP_PREFIX):
        return None
    try:
        raw = base64.b64decode(blob[len(WRAP_PREFIX) :], validate=True)
    except (binascii.Error, ValueError):
        return None
    if len(raw) < 12 + 16:  # nonce + minimum GCM tag
        return None
    for candidate in (token_secret, previous_secret):
        if candidate:
            try:
                return AESGCM(_server_key(candidate)).decrypt(raw[:12], raw[12:], b"totp")
            except InvalidTag:
                continue
    return None
