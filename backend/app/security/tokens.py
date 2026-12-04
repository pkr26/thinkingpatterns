"""Issue and verify signed session claims. Authentication also checks the token ID's
revocation state, account epoch, role and signing-key version. Legacy bearers without
a token ID use account-wide revocation on logout.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import math
import secrets
import time

# Bound the expiration claim before treating it as a usable timestamp.
MAX_EXP_EPOCH = 32_503_680_000

PURPOSE_PATIENT = "patient"
PURPOSE_THERAPIST = "therapist"
#: Token purpose values on the wire. Deliberately closed: "refresh" is NOT
#: added (the 24h TTL stands; per-token logout makes short sessions safe to
#: keep without a refresh-token lifecycle).
KNOWN_PURPOSES = frozenset({PURPOSE_PATIENT, PURPOSE_THERAPIST})

#: jti shape: 16 random bytes, hex-encoded (32 chars). 128 bits keeps a
#: revocation-table guess (or collision) beyond any practical budget.
JTI_HEX_CHARS = 32


class TokenError(Exception):
    """Raised when a token is malformed, forged, or expired."""


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(text: str) -> bytes:
    padding = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode(text + padding)


def new_jti() -> str:
    """Fresh 128-bit token id (hex)."""
    return secrets.token_hex(16)


def issue_token(
    user_id: str,
    secret: str,
    ttl_seconds: int,
    now: float | None = None,
    epoch: int = 1,
    purpose: str = PURPOSE_PATIENT,
    ksv: int = 1,
    jti: str | None = None,
    mfa_verified: bool = False,
) -> str:
    if ttl_seconds <= 0:
        raise ValueError("ttl_seconds must be positive")
    if purpose not in KNOWN_PURPOSES:
        raise ValueError(f"purpose must be one of {sorted(KNOWN_PURPOSES)}")
    issued = int(now if now is not None else time.time())
    payload = {
        "uid": user_id,
        "iat": issued,
        "exp": issued + ttl_seconds,
        "ep": epoch,
        # Every new token is individually revocable and scheme-stamped.
        # jti defaults fresh-random per call; the injectable parameter is
        # for deterministic tests only (never a request path).
        "jti": jti if jti is not None else new_jti(),
        "purpose": purpose,
        "ksv": ksv,
    }
    if mfa_verified:
        if purpose != PURPOSE_THERAPIST:
            raise ValueError("MFA session requires therapist purpose")
        payload["mfa"] = True
    body = _b64url_encode(
        json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    )
    signature = _b64url_encode(
        hmac.new(secret.encode("utf-8"), body.encode("ascii"), hashlib.sha256).digest()
    )
    return f"{body}.{signature}"


def verify_token(token: str, secret: str, now: float | None = None) -> dict:
    """Verify signature and expiry; return the payload dict."""
    if not isinstance(token, str) or "." not in token:
        raise TokenError("malformed token")
    try:
        body, signature = token.rsplit(".", 1)
        body_bytes = body.encode("ascii")
        signature_bytes = signature.encode("ascii")
    except (ValueError, UnicodeEncodeError) as exc:
        raise TokenError("malformed token") from exc
    expected = _b64url_encode(hmac.new(secret.encode("utf-8"), body_bytes, hashlib.sha256).digest())
    # The signature comparison is the timing-sensitive one: compare_digest,
    # never ==, so a forger cannot recover the MAC byte-by-byte.
    if not hmac.compare_digest(signature_bytes, expected.encode("ascii")):
        raise TokenError("bad signature")
    try:
        payload = json.loads(_b64url_decode(body))
    except (ValueError, json.JSONDecodeError) as exc:
        raise TokenError("malformed payload") from exc
    if not isinstance(payload, dict) or "uid" not in payload or "exp" not in payload:
        raise TokenError("malformed payload")
    # Field-shape hardening (reachable only with the signing secret, but the
    # module's contract is TokenError-or-payload, never a 500): `uid` is used
    # directly as a SQLAlchemy key downstream, so any JSON value that is not
    # a non-empty string is rejected here. `ep` feeds `payload.get("ep", 1)`
    # compared against the account epoch in deps.require_user — JSON `true`
    # compares equal to integer 1, so bools are rejected explicitly.
    uid = payload["uid"]
    if not isinstance(uid, str) or not uid:
        raise TokenError("malformed payload")
    if "ep" in payload:
        ep = payload["ep"]
        if ep is not None and (isinstance(ep, bool) or not isinstance(ep, int)):
            raise TokenError("malformed payload")
    exp = payload["exp"]
    # A non-numeric exp ("tomorrow", null, ...) would raise TypeError on the
    # comparison below and surface as a 500; bool is rejected explicitly even
    # though it IS an int — JSON true is not a timestamp. Non-finite floats
    # parse fine in Python's json (NaN/Infinity literals) and break the
    # expiry check: ``nan <= now`` is False, so a NaN exp would never expire.
    if isinstance(exp, bool) or not isinstance(exp, (int, float)):
        raise TokenError("malformed payload")
    # Arbitrary-precision JSON integers can overflow when converted to a timestamp.
    try:
        finite = math.isfinite(exp)
    except OverflowError:
        finite = False
    if not finite or exp > MAX_EXP_EPOCH:
        raise TokenError("malformed payload")
    # Check claim shapes here. Authentication checks the live signing scheme, account role
    # and revocation state.
    if "jti" in payload:
        jti = payload["jti"]
        if (
            not isinstance(jti, str)
            or len(jti) != JTI_HEX_CHARS
            or any(c not in "0123456789abcdef" for c in jti)
        ):
            raise TokenError("malformed payload")
    if "purpose" in payload:
        purpose = payload["purpose"]
        if not isinstance(purpose, str) or purpose not in KNOWN_PURPOSES:
            raise TokenError("malformed payload")
    if "ksv" in payload:
        ksv = payload["ksv"]
        if isinstance(ksv, bool) or not isinstance(ksv, int) or ksv < 1:
            raise TokenError("malformed payload")
    if exp <= (now if now is not None else time.time()):
        raise TokenError("token expired")
    return payload
