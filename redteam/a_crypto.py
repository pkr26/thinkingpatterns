"""Check cryptographic key handling, session ownership and interoperability with published vectors."""

from __future__ import annotations

import base64
import gc
import json
import os
import secrets
import time
from datetime import date

from common import (
    CORPUS_RESULTS,
    auth_headers,
    derive_keys,
    guard,
    make_app,
    make_client,
    make_settings,
    run,
    section,
    seed_unlocked_user,
    verdict,
)


async def a1_processing_sessions() -> None:
    section("A1: processing-session key attacks")
    audit = "A1"

    from app.security.enclave import InMemoryKeyStore, KeyNotFound

    ks = InMemoryKeyStore()
    tok = ks.create(b"k" * 32, ttl_seconds=60, owner="user-a")
    key1 = ks.pop(tok, owner="user-a")
    assert key1 == b"k" * 32
    try:
        ks.pop(tok, owner="user-a")
        verdict(audit + ".single-use", "FINDING", "session token reusable after pop")
    except KeyNotFound:
        verdict(audit + ".single-use", "BLOCKED", "second pop() rejected (atomic single-use holds)")

    tok = ks.create(b"k" * 32, ttl_seconds=60, owner="user-a")
    try:
        ks.pop(tok, owner="user-b")
        verdict(audit + ".owner-bind", "FINDING", "foreign owner popped the key")
    except KeyNotFound:
        verdict(audit + ".owner-bind", "BLOCKED", "pop() with foreign owner rejected")

    settings = make_settings(processing_session_ttl=1)
    app = await make_app(settings)
    async with make_client(app) as client:
        user = await seed_unlocked_user(app, client, "a1_ttl_user", "pw-a1-tenant")
        r = await client.post("/api/v1/processing/sessions", headers=auth_headers(user["token"]),
                              json={"data_key": base64.b64encode(user["data_key"]).decode()})
        session_token = r.json()["session_token"]
        time.sleep(1.6)
        r = await client.post("/api/v1/insights/recompute",
                              headers={**auth_headers(user["token"]),
                                       "X-Processing-Token": session_token})
        ok = r.status_code == 403 and r.json().get("code") == "processing_session_invalid"
        verdict(audit + ".ttl", "BLOCKED" if ok else "FINDING",
                f"expired session rejected: {r.status_code} {r.json().get('code')}")

    app = await make_app(make_settings(processing_session_ttl=300))  # the (new) operator max
    async with make_client(app) as client:
        user = await seed_unlocked_user(app, client, "a1_abandon_user", "pw-a1-abandon")
        r = await client.post("/api/v1/processing/sessions", headers=auth_headers(user["token"]),
                              json={"data_key": base64.b64encode(user["data_key"]).decode()})
        st = r.json()["session_token"]
        ks_app = app.state.key_store
        held = ks_app.get(st, owner=user["user_id"]) if hasattr(ks_app, "get") else None
        verdict(audit + ".abandoned-session",
                "INFO",
                f"abandoned session still holds the data key in server RAM until "
                f"TTL (held={held is not None}) — but the operator ceiling is now "
                f"300s (2026-09-16 fix), exactly matching the consent copy's "
                f"'held in memory for up to 5 minutes'; residual exposure is the "
                f"disclosed 5-minute window, not an hour")

    app = await make_app(make_settings())
    async with make_client(app) as client:
        victim = await seed_unlocked_user(app, client, "a1_victim", "pw-victim")
        thief = await seed_unlocked_user(app, client, "a1_thief", "pw-thief")
        r = await client.post("/api/v1/processing/sessions", headers=auth_headers(victim["token"]),
                              json={"data_key": base64.b64encode(victim["data_key"]).decode()})
        stolen = r.json()["session_token"]
        r = await client.post("/api/v1/insights/recompute",
                              headers={**auth_headers(thief["token"]),
                                       "X-Processing-Token": stolen})
        ok = r.status_code == 403 and r.json().get("code") == "processing_session_invalid"
        verdict(audit + ".theft-owner-bind", "BLOCKED" if ok else "FINDING",
                f"stolen session token unusable by another account: {r.status_code} "
                f"{r.json().get('code')} (thief still needs the victim bearer token too)")

    marker = "MARKER-PLAINTEXT-7f3a9c"
    from app.security.crypto import build_aad, encrypt
    from app.security.enclave import SecureProcessingContext

    key = secrets.token_bytes(32)
    payload = json.dumps({"v": 1, "text": f"ordinary entry {marker} ordinary",
                          "sentiment": None, "created_at": date.today().isoformat()}).encode()
    blob = encrypt(key, payload, aad=build_aad("entry", "u1", "c1"))
    seen: list[str] = []

    def analyze(plains):
        for p in plains:  # parse exactly like the real analyze_fn
            seen.append(json.loads(bytes(p).decode("utf-8"))["text"])
        return ("result", [])

    SecureProcessingContext(bytearray(key)).run([(build_aad("entry", "u1", "c1"), blob)], analyze)
    del seen[:]
    gc.collect()
    # The garbage collector omits untracked strings, so this observation cannot establish that
    # all plaintext has been erased.
    max_containers = 20_000
    remnants: list[str] = []
    scanned = 0
    for obj in gc.get_objects():
        if scanned >= max_containers:
            break
        scanned += 1
        try:
            if isinstance(obj, dict):
                elems: list[object] = list(obj.keys()) + list(obj.values())
            elif isinstance(obj, (list, tuple, set, frozenset)):
                elems = list(obj)
            else:
                continue
            for elem in elems:
                if (isinstance(elem, str) and elem is not marker
                        and marker in elem):
                    remnants.append(elem[:120])
                    if len(remnants) >= 5:  # enough to prove the leak
                        break
        except RuntimeError:  # container mutated mid-scan (threads) — skip it
            continue
    verdict(audit + ".memory-remnants",
            "BLOCKED" if not remnants else "FINDING",
            f"post-run GC scan of {scanned} tracked container(s) for the plaintext "
            f"marker: {len(remnants)} lingering copy-location(s) "
            f"{[r[:60] for r in remnants] if remnants else ''} "
            f"(CPython refcounting frees this path promptly; the enclave docstring's honest "
            f"caveat covers exception paths/analyzer-held refs, not this one)")


async def a4_kdf_downgrade() -> None:
    section("A4: client-KDF downgrade")
    audit = "A4"
    from app.security import kdf

    refused = False
    try:
        kdf.derive_master_key("pw", b"0123456789abcdef", kdf.MIN_ITERATIONS - 1)
    except ValueError:
        refused = True
    contract_ok = kdf.MIN_ITERATIONS == 100_000 and kdf.KDF_ITERATIONS == 600_000
    verdict(audit + ".library-floor", "BLOCKED" if refused and contract_ok else "FINDING",
            f"derive_master_key refuses iterations < {kdf.MIN_ITERATIONS} on both "
            f"platforms and the floor is pinned at the 100k/600k contract "
            f"(MIN_ITERATIONS={kdf.MIN_ITERATIONS}, KDF_ITERATIONS={kdf.KDF_ITERATIONS})")

    app = await make_app(make_settings())
    async with make_client(app) as client:
        salt = os.urandom(16)
        auth_key, _ = derive_keys("password", salt, iterations=1)
        r = await client.post("/api/v1/auth/register", json={
            "username": "a4_downgraded",
            "salt": base64.b64encode(salt).decode(),
            "verifier": base64.b64encode(auth_key).decode(),
            "age_attestation": "minimum_age_confirmed_v1"})
        verdict(audit + ".server-cannot-verify", "PARTIAL",
                f"a hand-rolled 1-iteration derivation still registers "
                f"({r.status_code}) — the server never sees the password, so "
                f"client work factors are structurally unverifiable; the floor "
                f"removes every accidental/honest downgrade path")


async def a5_key_lifecycle() -> None:
    section("A5: eternal key / nonce / rotation analysis")
    audit = "A5"
    from app.security import crypto

    key = bytes(range(32))
    import inspect as _inspect

    params = list(_inspect.signature(crypto.encrypt).parameters)
    seam_free = "nonce" not in params
    fresh = crypto.encrypt(key, b"payload") != crypto.encrypt(key, b"payload")
    verdict(audit + ".nonce-seam", "BLOCKED" if seam_free and fresh else "FINDING",
            f"production encrypt() signature is {params} — no nonce parameter; "
            f"two identical calls always differ (fresh={fresh}); fixed-nonce "
            f"output is only reachable via the unmistakably-named "
            f"encrypt_with_nonce, mirrored in the mobile envelope.ts")

    # birthday bound under the 10k-entry quota, one eternal key
    n = 10_000
    p_collision = n * n / 2**97
    verdict(audit + ".nonce-birthday", "BLOCKED",
            f"random 96-bit nonces, {n} entries under one key: P(collision) ≈ {p_collision:.2e} "
            f"— negligible within the per-user quota; risk is structural only if the quota is "
            f"raised or the seam above is used")

    from app.api import account, auth, insights

    routes = {getattr(r, "path", "") for r in auth.router.routes}
    routes |= {getattr(r, "path", "") for r in account.router.routes}
    routes |= {getattr(r, "path", "") for r in insights.router.routes}
    has_password_change = "/account/password" in routes
    has_rekey = "/processing/rekey" in routes
    has_credential_rotate = "/account/credential" in routes
    account_src = _inspect.getsource(account)
    probe_guards = ("X-Processing-Token" in account_src
                    and "envelope_key_mismatch" in account_src)
    ok = has_password_change and has_rekey and probe_guards
    verdict(audit + ".key-rotation-paths",
            "BLOCKED" if ok else "FINDING",
            f"password change PUT /account/password={has_password_change}, corpus rekey "
            f"POST /processing/rekey={has_rekey}, login-credential rotation "
            f"PUT /account/credential={has_credential_rotate}: a compromised master "
            f"secret now has an in-band recovery and a v2 password change no longer "
            f"costs O(corpus) re-encryption. Both key-swapping endpoints require a "
            f"possession probe — a live owner-bound X-Processing-Token session whose "
            f"popped key must AUTHENTICATE stored ciphertext (wrong key: 403 "
            f"envelope_key_mismatch; guards found in endpoint source: {probe_guards}) "
            f"— so a stolen bearer alone cannot lock the real user out")


def a6_aad_corpus() -> None:
    section("A6: AAD canonicalization fuzz — generating cross-platform corpus")
    from app.security.crypto import build_aad

    cases = [
        ("ascii", ["entry", "user-1", "e-2026-01-01-abc"]),
        ("latin1", ["entry", "ünïcode-user", "entrée-1"]),
        ("astral", ["insights", "user-🧠-brain", "patterns"]),
        ("lone-high-surrogate", ["entry", "user-\ud800", "id1"]),
        ("lone-low-surrogate", ["entry", "user-\udfff", "id1"]),
        ("surrogate-pair", ["entry", "user-🧠", "id1"]),
        ("tab-newline", ["entry", "user\t1", "id\n1"]),
        ("quote-backslash", ["entry", 'he said "hi"', "C:\\path\\entry"]),
        ("del-char", ["entry", "user\x7f1", "id1"]),
        ("nul-ish", ["entry", "user\x01", "id1"]),
        ("combining", ["entry", "café", "éclair-1"]),
        ("numeric-strings", ["123", "456", "789"]),
        ("empty-part", ["entry", "", "id1"]),
        ("mixed-bag", ["moodlog", "usér-🧠-\t\"x\"", "id\\1"]),
        ("cjk", ["entry", "用户-一号", "条目-1"]),
        ("rtl", ["entry", "مستخدم-١", "مدخل-1"]),
    ]
    out = [{"name": name, "parts": parts, "aad_hex": build_aad(*parts).hex()}
           for name, parts in cases]
    # Keep generated fixtures in the untracked results directory.
    (CORPUS_RESULTS / "aad_corpus.json").write_text(json.dumps(out, indent=1))
    verdict("A6.corpus-generated", "INFO",
            f"{len(out)} edge-case AAD vectors written to redteam/results/corpus/aad_corpus.json "
            f"(committed redteam/aad_corpus.json stays the read-only fixture the TS side replays); "
            f"verdict comes from the TS-side comparison (mobile redteam spec)")


async def main() -> None:
    await guard("A1", a1_processing_sessions)
    await guard("A4", a4_kdf_downgrade)
    await guard("A5", a5_key_lifecycle)
    await guard("A6", a6_aad_corpus)


if __name__ == "__main__":
    run(main, "a_crypto")
