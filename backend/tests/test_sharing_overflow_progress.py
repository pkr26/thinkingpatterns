"""Sharing admission for two clinic charts with live overflow guards."""

import asyncio

import pytest

from app.api import therapist
from app.locks import UserLocks
from app.models import Consent, User
from app.security.tokens import PURPOSE_THERAPIST, issue_token
from tests.test_full_backend_collection_contracts import account


@pytest.mark.parametrize(
    "independent_patient",
    ["225ec6d2e50b49edb720db2fb03f5e31", "5d203f2576ca4178bd2de933d694c8c0"],
)
async def test_independent_clinic_chart_can_revalidate_while_another_chart_is_open(
    app, client, monkeypatch, independent_patient
):
    on_call = "5a486531020143e0bd81d544bb08d0dc"
    first_clinician = "f02891c9b0ec431fa4ff5cd52e606442"
    first_patient = "29aaf9b1c8f140e4849c96c4e47be022"
    second_clinician = "ed59bd3a9fda495ea1917604ffbf5b87"
    settings = app.state.settings
    registry = UserLocks(max_keys=1)
    monkeypatch.setattr(therapist, "sharing_locks", registry)

    async with app.state.sessionmaker() as session:
        session.add_all(
            account(clinician, role="therapist", totp_enabled=True)
            for clinician in (on_call, first_clinician, second_clinician)
        )
        session.add_all(account(patient) for patient in (first_patient, independent_patient))
        await session.flush()
        session.add_all(
            [
                Consent(user_id=first_patient, therapist_id=first_clinician, share_voice=True),
                Consent(user_id=independent_patient, therapist_id=second_clinician),
            ]
        )
        await session.commit()

    async def check_chart(clinician, patient):
        token = issue_token(
            clinician,
            settings.auth_token_secret,
            ttl_seconds=300,
            epoch=2,
            purpose=PURPOSE_THERAPIST,
            ksv=settings.auth_secret_version,
            mfa_verified=True,
        )
        return await client.head(
            f"/api/therapist/patients/{patient}/insights",
            headers={"Authorization": f"Bearer {token}"},
        )

    chart_open, close_chart = asyncio.Event(), asyncio.Event()
    active_consent = therapist._active_consent

    async def hold_first_chart(session, clinician, patient_id, **kwargs):
        consent = await active_consent(session, clinician, patient_id, **kwargs)
        if patient_id == first_patient:
            chart_open.set()
            await close_chart.wait()
        return consent

    monkeypatch.setattr(therapist, "_active_consent", hold_first_chart)
    async with app.state.sessionmaker() as session:
        on_call_clinician = await session.get(User, on_call)
        async with therapist._therapist_sharing_guard(session, on_call_clinician):
            await session.commit()
            # Keep one dedicated clinic slot and the first clinic's two overflow guards live.
            first = asyncio.create_task(check_chart(first_clinician, first_patient))
            try:
                await asyncio.wait_for(chart_open.wait(), timeout=3)
                assert registry.total_overflow_refs() == 2
                concurrent = await asyncio.wait_for(
                    check_chart(second_clinician, independent_patient), timeout=3
                )
                assert not first.done()
            finally:
                close_chart.set()
                first_result = await asyncio.wait_for(first, timeout=3)

    after_release = await check_chart(second_clinician, independent_patient)
    assert (first_result.status_code, first_result.headers.get("X-Share-Voice")) == (204, "true")
    assert (after_release.status_code, after_release.headers.get("X-Share-Voice")) == (204, "false")
    assert (concurrent.status_code, concurrent.headers.get("X-Share-Voice")) == (204, "false")
    assert registry.total_overflow_refs() == 0
