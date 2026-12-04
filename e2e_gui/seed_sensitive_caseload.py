"""Extend the development caseload with an active sensitive-pattern patient.

Backdate the consent and note timestamps to exercise sorting, and keep the
patient’s share active to exercise the sensitive card and caseload banner."""

from __future__ import annotations

import argparse
import asyncio
import sys
from datetime import date, timedelta
from pathlib import Path
from types import SimpleNamespace

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO / "backend"))

import seed_caseload as caseload  # noqa: E402

GINA = "audit-gina"
GINA_PW = "audit-gina-2026"


def previous_gina_text(day: date) -> str:
    if day.day % 9 == 0:
        return (
            "Hard stretch. cutting again after the argument, numb the whole evening. Ate nothing."
        )
    if day.weekday() == 6:
        return "Sunday again, low and flat. Didn't leave the flat, just watched series."
    return "Work was fine. Cooked dinner, called my sister, slept okay."


def gina_text(day: date, anchor: date) -> str:
    content = "I watered the plants and walked past the old bookshop slowly."
    if (anchor - day).days <= 30:
        content += " I asked for help with thoughts of self-harm again after dinner."
    return content


async def seed(client, db, state):
    from app.models import Consent, TherapistNote, User
    from sqlalchemy import select, update

    therapist, anchor = await caseload.clinician(client, db, state)
    gina, journal_changed = await caseload.patient_fixture(
        client,
        db,
        GINA,
        GINA_PW,
        70,
        lambda day: gina_text(day, anchor.date()),
        anchor,
        previous_text_for=previous_gina_text,
    )
    _, new_grant = await caseload.grant(client, gina, therapist)
    patterns = await caseload.analyzed_patterns(
        client, db, gina, therapist, journal_changed or new_grant
    )
    if not any(pattern["detail"].get("sensitive") for pattern in patterns):
        raise RuntimeError("The sensitive caseload fixture did not surface its expected pattern")

    # Only the named clinician's synthetic grants and exact fixture notes are backdated.
    offsets = {
        caseload.CAROL: 21,
        caseload.DAVE: 14,
        caseload.EVE: 7,
        caseload.FRANK: 21,
        GINA: 30,
    }
    async with db.begin() as conn:
        for name, age in offsets.items():
            patient_id = select(User.id).where(User.username == name).scalar_subquery()
            relationship = update(Consent).where(
                Consent.user_id == patient_id, Consent.therapist_id == therapist.user_id
            )
            await conn.execute(relationship.values(granted_at=anchor - timedelta(days=age)))
            if name == caseload.FRANK:
                await conn.execute(
                    relationship.where(Consent.status == "revoked").values(
                        revoked_at=anchor - timedelta(days=2)
                    )
                )
        carol_id = (
            await conn.execute(select(User.id).where(User.username == caseload.CAROL))
        ).scalar_one_or_none()
    if carol_id:
        carol = SimpleNamespace(user_id=carol_id)
        notes = await caseload.pages(
            client, f"/api/therapist/patients/{carol_id}/notes", therapist.headers
        )
        async with db.begin() as conn:
            for cid, content, edited, age, _ in caseload.CAROL_NOTES:
                note = caseload.find_note(therapist, carol, notes, cid, content, edited)
                if note:
                    await conn.execute(
                        update(TherapistNote)
                        .where(
                            TherapistNote.id == note["id"],
                            TherapistNote.therapist_id == therapist.user_id,
                            TherapistNote.user_id == carol_id,
                        )
                        .values(created_at=anchor - timedelta(days=age))
                    )
    print("Sensitive caseload ready.")


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--api", default="http://localhost:8001")
    parser.add_argument("--db-file", required=True, type=Path)
    parser.add_argument(
        "--mfa-file",
        type=Path,
        help="Local authenticator enrollment used for the caseload",
    )
    args = parser.parse_args()

    from sqlalchemy.ext.asyncio import create_async_engine

    url = "sqlite+aiosqlite:///" + str(args.db_file.resolve())
    db = create_async_engine(url)
    state = caseload.mfa_file_for(url, args.mfa_file)
    try:
        with caseload.fixture_lock(state):
            async with caseload.FixtureClient(base_url=args.api, timeout=60) as client:
                await seed(client, db, state)
    finally:
        await db.dispose()


if __name__ == "__main__":
    asyncio.run(main())
