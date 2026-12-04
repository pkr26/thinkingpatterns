"""Seed or resume a therapist caseload against a disposable development API.

The caseload includes active and revoked sharing, saved patterns, questionnaire
responses, and edited and pattern-anchored clinician notes.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import fcntl
import hashlib
import json
import os
import re
import sys
import tempfile
import time
from contextlib import contextmanager
from datetime import date, timedelta
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO / "backend"))
os.environ.setdefault("MINDPATTERN_ENV", "development")

import httpx  # noqa: E402
from app.models import ROLE_USER, Consent, User  # noqa: E402
from app.security import crypto, kdf, sharing, totp  # noqa: E402
from sqlalchemy import select, update  # noqa: E402
from sqlalchemy.engine import make_url  # noqa: E402
from sqlalchemy.ext.asyncio import create_async_engine  # noqa: E402
from tests.helpers import ClientEmulator, TherapistEmulator  # noqa: E402

THERAPIST = "audit-doc"
THERAPIST_PW = "Audit-Doc-2026!x"

CAROL = "audit-carol"
CAROL_PW = "audit-carol-2026"
DAVE = "audit-dave"
DAVE_PW = "audit-dave-2026"
EVE = "audit-eve"
EVE_PW = "audit-eve-2026"
FRANK = "audit-frank"
FRANK_PW = "audit-frank-2026"


# Fixture id, original text, revised text, days before the seed date, pattern anchor.
CAROL_NOTES = (
    (
        "n-carol-focus",
        "Session focus: work stress cycle — Sunday dread before Monday deadlines. "
        "Explored the anticipation vs. the actual day.",
        None,
        19,
        False,
    ),
    (
        "n-carol-pattern",
        "Pattern note: the sleep-interference phrase keeps recurring with the Sunday entries.",
        None,
        8,
        True,
    ),
    (
        "n-carol-intake",
        "First contact — intake summary, presenting concerns.",
        "First contact — intake summary. Updated: PHQ-9 14 today, item 9 endorsed (see measures). C-SSRS scheduled.",
        1,
        False,
    ),
)


def carol_text(day: date) -> str:
    if day.weekday() == 6:  # Sunday
        return (
            "Deadline at work looming, the boss piled on another project and a late meeting. "
            "Anxious, stressed, dreading the presentation. can't sleep, mind won't stop."
        )
    if day.day % 5 == 0:
        return "Busy but okay day. Walk by the river, felt calm and grateful. Slept deeply."
    return "Long walk by the river, felt calm and grateful. Cooked, ate well, slept deeply."


def dave_text(day: date) -> str:
    if day.weekday() == 0:  # Monday
        return "Slept barely four hours, exhausted at work, snapped at a colleague. Foggy all day."
    if day.weekday() == 5:  # Saturday
        return (
            "Family visit today — loud, busy, everyone asking questions. Glad to see them though."
        )
    if day.weekday() == 6:  # Sunday
        return "The day after family visits, drained and quiet. Didn't get much done."
    return "Steady day at work, gym in the evening, slept fine."


EVE_TEXT = "Quiet day, some reading, a little gardening. Feeling neutral."


def frank_text(day: date) -> str:
    if day.day % 9 == 0:
        return (
            "Rough week. cutting again after the fight, numb for hours afterwards. Skipped dinner."
        )
    return "Went to work, came home, watched something. Same as usual."


class FixtureClient(httpx.AsyncClient):
    """Honor development quotas during normal seeding and back-to-back drills."""

    async def send(self, request, **kwargs):
        for attempt in range(8):
            response = await super().send(request, **kwargs)
            if response.status_code != 429 or attempt == 7:
                return response
            await response.aclose()
            await asyncio.sleep(max(1, int(response.headers.get("Retry-After", 15))))


def mfa_file_for(db_url: str, requested: Path | None) -> Path:
    if requested is not None:
        return requested.expanduser().resolve()
    url = make_url(db_url)
    if url.get_backend_name() == "sqlite" and url.database:
        database = Path(url.database).resolve()
        return database.with_name(database.name + ".caseload-totp.json")
    state_dir = Path(os.environ.get("XDG_STATE_HOME", Path.home() / ".local" / "state"))
    identity = hashlib.sha256(url.render_as_string().encode()).hexdigest()[:16]
    return state_dir / "fathom-gui" / f"{THERAPIST}-{identity}.json"


@contextmanager
def fixture_lock(mfa_file: Path):
    """Serialize both seed programs, including enrollment and read-before-create steps."""
    mfa_file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with open(str(mfa_file) + ".lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def save_factor(path: Path, user_id: str, secret: str) -> None:
    # Save the server-issued factor before enabling it. A crash after confirmation
    # must leave the next run able to authenticate. mkstemp creates a mode-0600 file.
    if path.exists() and json.loads(path.read_text())["user_id"] != user_id:
        raise ValueError(f"{path} belongs to another fixture. Choose a separate --mfa-file.")
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as tmp:
        try:
            json.dump({"user_id": user_id, "secret_base32": secret}, tmp)
            tmp.flush()
            os.fsync(tmp.fileno())
        except BaseException:
            Path(tmp.name).unlink(missing_ok=True)
            raise
    os.replace(tmp.name, path)


def factor_code(secret: str) -> str:
    raw = base64.b32decode(secret + "=" * (-len(secret) % 8))
    return totp._code_for_counter(raw, int(time.time() // totp.STEP_SECONDS))


async def prepare_identity(client, db, account):
    async with db.connect() as conn:
        existing = (
            await conn.execute(select(User.id).where(User.username == account.username))
        ).scalar_one_or_none()
    if existing:
        response = await client.post("/api/auth/salt", json={"username": account.username})
        response.raise_for_status()
        account.salt = base64.b64decode(response.json()["salt"])
    # Use the real browser KDF even though our API helpers also support fast pytest keys.
    account.master_key = kdf.derive_master_key(account.password, account.salt)
    account.auth_key = kdf.derive_auth_key(account.master_key)
    return existing


async def clinician_login(client, therapist, user_id, state):
    payload = {"username": therapist.username, "verifier": therapist.auth_key_b64}
    if state.exists():
        saved = json.loads(state.read_text())
        if saved["user_id"] != user_id:
            raise ValueError("This authenticator enrollment belongs to another fixture")
        for attempt in range(2):
            login = await client.post(
                "/api/auth/login",
                json={**payload, "totp_code": factor_code(saved["secret_base32"])},
            )
            if (
                login.status_code != 401
                or login.json().get("code") != "totp_code_invalid"
                or attempt
            ):
                break
            # Another local drill may have used this step. Wait for the next valid code.
            await asyncio.sleep(totp.STEP_SECONDS - time.time() % totp.STEP_SECONDS + 0.1)
    else:
        login = await client.post("/api/auth/login", json=payload)
        if login.status_code == 401 and login.json().get("code") == "totp_required":
            raise RuntimeError(f"Existing clinician requires the enrollment file: {state}")
    login.raise_for_status()
    return login.json()


async def clinician(client, db, mfa_file: Path):
    therapist = TherapistEmulator(THERAPIST, THERAPIST_PW, "Dr. Audit Field")
    existing = await prepare_identity(client, db, therapist)
    therapist.wrap_kek = kdf.hkdf_sha256(
        therapist.master_key, None, sharing.PORTAL_WRAP_INFO
    )
    if existing:
        session = await clinician_login(client, therapist, existing, mfa_file)
    else:
        registration = await client.post(
            "/api/therapist/register",
            json={
                "username": therapist.username,
                "display_name": therapist.display_name,
                "salt": therapist.salt_b64,
                "verifier": therapist.auth_key_b64,
                "age_attestation": "minimum_age_confirmed_v1",
                "wrap_pub_key": therapist.wrap_pub_key,
                "wrap_key_blob": therapist.wrap_key_blob_b64(),
            },
        )
        registration.raise_for_status()
        session = registration.json()

    if session["role"] != "therapist":
        raise ValueError(f"{THERAPIST} is not a clinician fixture")
    therapist.user_id, therapist.token = session["user_id"], session["token"]
    therapist.notes_key = kdf.hkdf_sha256(
        therapist.master_key, None, sharing.PORTAL_NOTES_INFO
    )
    # Join the API identity and the supplied local DB before modifying fixture data.
    async with db.connect() as conn:
        created_at = (
            await conn.execute(
                select(User.created_at).where(
                    User.id == therapist.user_id,
                    User.username == THERAPIST,
                    User.role == "therapist",
                )
            )
        ).scalar_one()

    if session["mfa_enrollment_required"]:
        setup = await client.post(
            "/api/account/totp/setup",
            headers=therapist.headers,
            json={"verifier": therapist.auth_key_b64},
        )
        setup.raise_for_status()
        secret = setup.json()["secret_base32"]
        save_factor(mfa_file, therapist.user_id, secret)
        enabled = await client.post(
            "/api/account/totp/enable",
            headers=therapist.headers,
            json={"verifier": therapist.auth_key_b64, "code": factor_code(secret)},
        )
        enabled.raise_for_status()
        therapist.token = enabled.json()["session"]["token"]
    me = await client.get("/api/therapist/me", headers=therapist.headers)
    me.raise_for_status()
    therapist.wrap_pub_key = me.json()["wrap_pub_key"]
    therapist.stored_key_blob_b64 = me.json()["wrap_key_blob"]
    return therapist, created_at


async def patient_fixture(
    client, db, username, password, days, text_for, anchor, *, previous_text_for=None
):
    emu = ClientEmulator(username, password)
    existing = await prepare_identity(client, db, emu)
    if existing:
        session = await emu.login(client)
    else:
        response = await client.post(
            "/api/auth/register",
            json={
                "username": username,
                "salt": emu.salt_b64,
                "verifier": emu.auth_key_b64,
                "age_attestation": "minimum_age_confirmed_v1",
            },
        )
        response.raise_for_status()
        session = response.json()
        emu.user_id, emu.token = session["user_id"], session["token"]
    if session["role"] != ROLE_USER or session["key_scheme"] != "v1":
        raise ValueError(f"{username} is not the expected development patient fixture")
    emu.data_key = kdf.derive_data_key(emu.master_key)
    async with db.begin() as conn:
        created_at = (
            await conn.execute(
                select(User.created_at).where(User.id == emu.user_id, User.username == username)
            )
        ).scalar_one()
        fixture_start = anchor - timedelta(days=days + 2)
        if created_at > fixture_start:
            await conn.execute(
                update(User).where(User.id == emu.user_id).values(created_at=fixture_start)
            )
    entries = {
        row["client_entry_id"]: row for row in await pages(client, "/api/entries", emu.headers)
    }
    changed = False
    for offset in range(days, 0, -1):
        day = anchor.date() - timedelta(days=offset)
        cid = f"e-{day.isoformat()}"
        content = text_for(day)
        existing = entries.get(cid)
        if existing:
            if previous_text_for is None or existing["content_version"] != 1:
                continue
            # Update an untouched historical synthetic payload only. An owner edit
            # may use the same date and id but must survive a fixture repair.
            old_payload = {
                "v": 1,
                "text": previous_text_for(day),
                "sentiment": None,
                "created_at": day.isoformat(),
            }
            if (
                content == old_payload["text"]
                or emu.decrypt_entry(existing["blob"], cid, 1) != old_payload
            ):
                continue
        version = 2 if existing else 1
        payload = {
            "blob": emu.encrypt_entry(content, day, cid, None, version),
            "entry_date": day.isoformat(),
            "content_version": version,
        }
        if existing:
            response = await client.put(f"/api/entries/{cid}", headers=emu.headers, json=payload)
        else:
            response = await client.post(
                "/api/entries", headers=emu.headers, json={**payload, "client_entry_id": cid}
            )
        response.raise_for_status()
        changed = True
    print(f"  {username}: {days} fixture journal days ready")
    return emu, changed


async def pages(client, path, headers):
    rows = []
    offset = 0
    while True:
        params = {"offset": offset, "limit": 100}
        if path != "/api/consents":
            params["page_bytes"] = 2 * 1024 * 1024
        response = await client.get(path, headers=headers, params=params)
        response.raise_for_status()
        rows.extend(response.json())
        next_offset = response.headers.get("X-Next-Offset")
        if next_offset is None:
            return rows
        offset = int(next_offset)


async def record_measure(emu, client, mid: str, payload: dict, day: date) -> None:
    if any(
        row["client_measure_id"] == mid for row in await pages(client, "/api/measures", emu.headers)
    ):
        return
    blob = crypto.encrypt(
        emu.data_key,
        json.dumps(payload).encode(),
        crypto.build_aad("measure", emu.user_id, mid),
    )
    response = await client.post(
        "/api/measures",
        headers=emu.headers,
        json={
            "client_measure_id": mid,
            "blob": base64.b64encode(blob).decode(),
            "measure_date": day.isoformat(),
        },
    )
    response.raise_for_status()


async def analyzed_patterns(client, db, emu, therapist, changed):
    # A previous run can stop after granting access to an already analyzed patient.
    async with db.connect() as conn:
        has_summary = (
            await conn.execute(
                select(Consent.summary_blob.is_not(None)).where(
                    Consent.user_id == emu.user_id,
                    Consent.therapist_id == therapist.user_id,
                )
            )
        ).scalar_one()
    insights = await client.get("/api/insights", headers=emu.headers)
    insights.raise_for_status()
    if changed or not has_summary or not insights.json()["blob"]:
        await emu.recompute(client)
        insights = await client.get("/api/insights", headers=emu.headers)
        insights.raise_for_status()
    return emu.decrypt_blob(
        insights.json()["blob"], crypto.build_aad("insights", emu.user_id, "patterns")
    )["stats"]["patterns"]


async def grant(client, patient, therapist, *, ends_revoked=False):
    from app.api.consents import SHARING_DISCLOSURE_VERSION

    for row in await pages(client, "/api/consents", patient.headers):
        if row["therapist_id"] != therapist.user_id:
            continue
        if row["status"] == "revoked" and ends_revoked:
            return row, False
        if row["status"] == "active" and row["disclosure"] == SHARING_DISCLOSURE_VERSION:
            return row, False
    code = await therapist.create_pairing_code(client)
    lookup = await client.post(
        "/api/consents/pairing/lookup", headers=patient.headers, json={"code": code}
    )
    lookup.raise_for_status()
    body = lookup.json()
    if body["therapist_id"] != therapist.user_id:
        raise ValueError("Pairing did not resolve to the fixture clinician")
    eph, wrapped = sharing.wrap_data_key(
        patient.data_key, body["wrap_pub_key"], patient.user_id, therapist.user_id
    )
    response = await client.post(
        "/api/consents",
        headers={**patient.headers, "X-Account-Verifier": patient.auth_key_b64},
        json={
            "code": code,
            "ephemeral_pub": eph,
            "wrapped_key": wrapped,
            "disclosure": SHARING_DISCLOSURE_VERSION,
        },
    )
    response.raise_for_status()
    return response.json(), True


def find_note(therapist, patient, notes, cid, text, edited_text=None):
    for note in notes:
        note_id = note["client_note_id"]
        if note_id == cid:
            return note
        if re.fullmatch(r"n-[0-9a-f]{12}", note_id):
            # Former seeders used random ids. Only adopt an exact fixture text.
            try:
                content = therapist.decrypt_note(patient, note_id, note["blob"])["text"]
            except (ValueError, KeyError, UnicodeError, crypto.TamperError):
                continue
            if content in (text, edited_text):
                return note
    return None


async def ensure_note(client, therapist, patient, cid, text, pattern_pid=None, edited_text=None):
    path = f"/api/therapist/patients/{patient.user_id}/notes"
    notes = await pages(client, path, therapist.headers)
    note = find_note(therapist, patient, notes, cid, text, edited_text)
    if note is None:
        response = await client.post(
            path,
            headers=therapist.headers,
            json={
                "client_note_id": cid,
                "pattern_pid": pattern_pid,
                "blob": therapist.encrypt_note(patient, cid, text),
            },
        )
        response.raise_for_status()
        note = response.json()
    if edited_text and note["version"] == 1:
        cid = note["client_note_id"]
        if therapist.decrypt_note(patient, cid, note["blob"])["text"] == text:
            response = await client.patch(
                f"/api/therapist/notes/{note['id']}",
                headers=therapist.headers,
                json={
                    "base_version": 1,
                    "blob": therapist.encrypt_note(patient, cid, edited_text),
                },
            )
            response.raise_for_status()
    return note


def first_pattern_id(patterns):
    return next(
        p["detail"]["pattern_pid"] for p in patterns if p.get("detail", {}).get("pattern_pid")
    )


async def seed(client, db, state):
    therapist, anchor = await clinician(client, db, state)
    today = anchor.date()
    carol, journal_changed = await patient_fixture(
        client, db, CAROL, CAROL_PW, 70, carol_text, anchor
    )
    for mid, measure, score, item9, age in [
        ("m-phq9-flag", "phq9", 14, 2, 0),
        ("m-gad7", "gad7", 9, None, 3),
        ("m-phq9-old", "phq9", 5, 0, 10),
    ]:
        day = today - timedelta(days=age)
        payload = {
            "v": 1,
            "measure": measure,
            "score": score,
            "completed_at": day.isoformat(),
        }
        if item9 is not None:
            payload["item9"] = item9
        await record_measure(carol, client, mid, payload, day)
    _, new_grant = await grant(client, carol, therapist)
    patterns = await analyzed_patterns(client, db, carol, therapist, journal_changed or new_grant)
    for cid, content, edited, _, anchored in CAROL_NOTES:
        await ensure_note(
            client,
            therapist,
            carol,
            cid,
            content,
            first_pattern_id(patterns) if anchored else None,
            edited,
        )

    dave, journal_changed = await patient_fixture(client, db, DAVE, DAVE_PW, 70, dave_text, anchor)
    day = today - timedelta(days=2)
    await record_measure(
        dave,
        client,
        "m-gad7-dave",
        {"v": 1, "measure": "gad7", "score": 6, "completed_at": day.isoformat()},
        day,
    )
    _, new_grant = await grant(client, dave, therapist)
    await analyzed_patterns(client, db, dave, therapist, journal_changed or new_grant)
    await ensure_note(
        client,
        therapist,
        dave,
        "n-dave-sleep",
        "Sleep hygiene discussion planned for next session.",
    )

    eve, _ = await patient_fixture(client, db, EVE, EVE_PW, 10, lambda _: EVE_TEXT, anchor)
    await record_measure(
        eve,
        client,
        "m-gad7-eve",
        {"v": 1, "measure": "gad7", "score": 4, "completed_at": today.isoformat()},
        today,
    )
    await grant(client, eve, therapist)

    frank, journal_changed = await patient_fixture(
        client, db, FRANK, FRANK_PW, 70, frank_text, anchor
    )
    consent, new_grant = await grant(client, frank, therapist, ends_revoked=True)
    if consent["status"] == "active":
        patterns = await analyzed_patterns(
            client, db, frank, therapist, journal_changed or new_grant
        )
        await ensure_note(
            client,
            therapist,
            frank,
            "n-frank-general",
            "Safety plan reviewed; crisis line on the fridge.",
        )
        await ensure_note(
            client,
            therapist,
            frank,
            "n-frank-pattern",
            "Discussed the returning self-harm urges — see the flagged pattern.",
            first_pattern_id(patterns),
        )
        response = await client.delete(
            f"/api/consents/{consent['id']}",
            headers={**frank.headers, "X-Account-Verifier": frank.auth_key_b64},
        )
        response.raise_for_status()
    print(
        f"Caseload ready. Clinician {THERAPIST} / {THERAPIST_PW}. Authenticator enrollment: {state}"
    )


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--api", default="http://localhost:8001")
    parser.add_argument("--db-url", required=True)
    parser.add_argument(
        "--mfa-file", type=Path, help="Path to the local fixture authenticator file"
    )
    args = parser.parse_args()
    state = mfa_file_for(args.db_url, args.mfa_file)
    db = create_async_engine(args.db_url)
    try:
        with fixture_lock(state):
            async with FixtureClient(base_url=args.api, timeout=60) as client:
                await seed(client, db, state)
    finally:
        await db.dispose()


if __name__ == "__main__":
    asyncio.run(main())
