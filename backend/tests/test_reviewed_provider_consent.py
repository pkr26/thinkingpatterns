"""Approval is bound to the terms the patient reviewed."""

import asyncio
import base64
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from sqlalchemy import select

from app.api import account
from app.deps import ApiError
from app.models import AccessLog, ConsentEvent, User
from app.schemas import LlmConsentRequest, VoiceConsentRequest
from app.services import llm, stt
from tests.helpers import ClientEmulator, reviewed_provider_terms


def configure_providers(settings):
    settings.audio_enabled = True
    settings.stt_url = "https://transcription.example.test/v1"
    settings.llm_url = "https://translation.example.test/v1"


@pytest.mark.parametrize("kind", ["llm", "voice"])
async def test_consent_grant_returns_timestamp_and_withdrawal_clears_evidence(
    settings, monkeypatch, kind
):
    configure_providers(settings)
    now = datetime(2026, 10, 4, tzinfo=UTC)
    owner = User(id="a" * 32, role="user", token_epoch=1, is_active=True)
    setattr(owner, f"{kind}_consent", False)
    result = Mock()
    result.scalars.return_value.first.return_value = owner
    session = SimpleNamespace(
        execute=AsyncMock(return_value=result), add=Mock(), commit=AsyncMock()
    )
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(settings=settings)))
    monkeypatch.setattr(account, "_require_step_up_or_verifier", AsyncMock())
    monkeypatch.setattr(account, "append_access_log", AsyncMock())
    monkeypatch.setattr(account, "add_consent_event", AsyncMock())
    monkeypatch.setattr(account, "utcnow", lambda: now)

    if kind == "llm":
        handler, body_model = account.set_llm_consent, LlmConsentRequest
        disclosure, policy = llm.LLM_DISCLOSURE_VERSION, llm.processing_policy_fingerprint(settings)
        assert account.LLM_DISCLOSURE_VERSION == disclosure
    else:
        handler, body_model = account.set_voice_consent, VoiceConsentRequest
        disclosure, policy = stt.STT_DISCLOSURE_VERSION, stt.processing_policy_fingerprint(settings)
        assert account.VOICE_DISCLOSURE_VERSION == disclosure

    grant = body_model(
        enabled=True, reviewed_policy_fingerprint=policy, reviewed_disclosure_version=disclosure
    )
    granted = await handler(grant, request, owner, session, None)
    assert granted.enabled and granted.active_for_current_policy
    assert getattr(granted, f"{kind}_consent_at") == now
    assert getattr(granted, f"{kind}_consent_disclosure") == disclosure
    assert getattr(granted, f"{kind}_consent_policy") == policy

    with pytest.raises(ApiError) as review:
        await handler(body_model(enabled=True), request, owner, session, None)
    assert review.value.status_code == 409
    assert review.value.code == "consent_review_required"
    assert (
        review.value.detail == "review the current third-party processing terms and confirm again"
    )

    if kind == "voice":
        settings.audio_enabled = False
        with pytest.raises(ApiError) as unavailable:
            await handler(grant, request, owner, session, None)
        assert unavailable.value.status_code == 409
        assert unavailable.value.code == "stt_unavailable"

    withdrawn = await handler(body_model(enabled=False), request, owner, session, None)
    assert not withdrawn.enabled and not withdrawn.active_for_current_policy
    for suffix in ("at", "disclosure", "policy"):
        field = f"{kind}_consent_{suffix}"
        assert getattr(withdrawn, field) is None
        assert getattr(owner, field) is None
    assert session.commit.await_count == 2


async def evidence(app, owner_id, kind):
    async with app.state.sessionmaker() as session:
        owner = await session.get(User, owner_id)
        assert owner is not None
        record = tuple(
            getattr(owner, field)
            for field in (
                f"{kind}_consent",
                f"{kind}_consent_at",
                f"{kind}_consent_disclosure",
                f"{kind}_consent_policy",
            )
        )
        events = (
            await session.execute(
                select(ConsentEvent.action, ConsentEvent.disclosure, ConsentEvent.policy)
                .where(ConsentEvent.user_id == owner_id, ConsentEvent.kind == kind)
                .order_by(ConsentEvent.occurred_at, ConsentEvent.id)
            )
        ).all()
        actions = (
            await session.scalars(
                select(AccessLog.action)
                .where(AccessLog.user_id == owner_id)
                .order_by(AccessLog.chain_seq)
            )
        ).all()
        return record, events, actions


@pytest.mark.parametrize(("kind", "provider"), [("llm", "llm"), ("voice", "stt")])
async def test_provider_enable_validates_the_review_even_for_an_existing_yes(
    client, app, settings, kind, provider
):
    configure_providers(settings)
    patient = ClientEmulator(f"reviewed-{kind}", "synthetic-password")
    await patient.register(client)
    path = f"/api/account/{kind}-consent"
    proof = {"enabled": True, "verifier": patient.auth_key_b64}
    reviewed = await reviewed_provider_terms(client, provider)
    initial = await evidence(app, patient.user_id, kind)

    no_proof = await client.put(path, headers=patient.headers, json={"enabled": True})
    assert no_proof.status_code == 403 and no_proof.json()["code"] == "step_up_required"
    missing = await client.put(path, headers=patient.headers, json=proof)
    assert missing.status_code == 409 and missing.json()["code"] == "consent_review_required"
    for malformed in ("A" * 64, "a" * 63, "a" * 64 + "\n", "z" * 64):
        response = await client.put(
            path,
            headers=patient.headers,
            json={**proof, **reviewed, "reviewed_policy_fingerprint": malformed},
        )
        assert response.status_code == 422, response.text
    wrong_disclosure = await client.put(
        path,
        headers=patient.headers,
        json={**proof, **reviewed, "reviewed_disclosure_version": "unreviewed"},
    )
    assert wrong_disclosure.status_code == 409
    assert wrong_disclosure.json()["code"] == "consent_review_required"
    assert await evidence(app, patient.user_id, kind) == initial

    granted = await client.put(path, headers=patient.headers, json={**proof, **reviewed})
    assert granted.status_code == 200 and granted.json()["active_for_current_policy"]
    approved = await evidence(app, patient.user_id, kind)
    missing_again = await client.put(path, headers=patient.headers, json=proof)
    assert missing_again.status_code == 409
    assert missing_again.json()["code"] == "consent_review_required"
    assert await evidence(app, patient.user_id, kind) == approved


@pytest.mark.parametrize(("kind", "provider"), [("llm", "llm"), ("voice", "stt")])
@pytest.mark.parametrize("change", ["provider", "disclosure"])
async def test_queued_review_preserves_old_evidence_and_blocks_dispatch_until_fresh_consent(
    client, app, settings, monkeypatch, kind, provider, change
):
    configure_providers(settings)
    patient = ClientEmulator(f"queued-{kind}-review", "synthetic-password")
    await patient.register(client)
    path = f"/api/account/{kind}-consent"
    proof = {"enabled": True, "verifier": patient.auth_key_b64}
    if kind == "llm":
        # Edited translation also needs current voice consent. Leave that
        # independent permission current throughout the translation test.
        voice = await client.put(
            "/api/account/voice-consent",
            headers=patient.headers,
            json={**proof, **(await reviewed_provider_terms(client, "stt"))},
        )
        assert voice.status_code == 200, voice.text
    reviewed = await reviewed_provider_terms(client, provider)
    old_grant = await client.put(path, headers=patient.headers, json={**proof, **reviewed})
    assert old_grant.status_code == 200, old_grant.text
    old_evidence = await evidence(app, patient.user_id, kind)

    providers_called = []

    async def transcribe(audio, mime):
        providers_called.append("transcription")
        return stt.TranscriptionResult(text="hola", language_iso="es", language_raw="es")

    async def translate(settings, text, source_lang):
        providers_called.append("translation")
        return "hello"

    monkeypatch.setattr(stt, "get_stt", lambda settings: SimpleNamespace(transcribe=transcribe))
    monkeypatch.setattr(stt, "translate_to_english", translate)
    reauthenticated = asyncio.Event()
    real_proof = account._require_step_up_or_verifier

    async def observe_proof(*args, **kwargs):
        result = await real_proof(*args, **kwargs)
        reauthenticated.set()
        return result

    monkeypatch.setattr(account, "_require_step_up_or_verifier", observe_proof)
    async with asyncio.TaskGroup() as requests:
        async with account.lifecycle_locks.hold(f"llm-lifecycle:{patient.user_id}"):
            pending = requests.create_task(
                client.put(path, headers=patient.headers, json={**proof, **reviewed})
            )
            await asyncio.wait_for(reauthenticated.wait(), timeout=5)
            if change == "provider":
                setattr(settings, f"{provider}_provider_name", "Replacement provider")
            elif kind == "llm":
                monkeypatch.setattr(llm, "LLM_DISCLOSURE_VERSION", "v-review-test")
            else:
                monkeypatch.setattr(stt, "STT_DISCLOSURE_VERSION", "v-review-test")

    refused = pending.result()
    assert refused.status_code == 409 and refused.json()["code"] == "consent_review_required"
    assert await evidence(app, patient.user_id, kind) == old_evidence
    stale = await client.get(path, headers=patient.headers)
    assert stale.status_code == 200 and stale.json()["enabled"]
    assert not stale.json()["active_for_current_policy"]

    if kind == "llm":
        dispatch_path = "/api/audio/translations"
        payload = {"text": "hola", "source_lang": "es"}
    else:
        dispatch_path = "/api/audio/transcriptions"
        payload = {
            "audio_b64": base64.b64encode(b"synthetic-audio").decode("ascii"),
            "mime": "audio/webm",
            "duration_seconds": 1,
        }
    stale_dispatch = await client.post(dispatch_path, headers=patient.headers, json=payload)
    if kind == "llm":
        assert stale_dispatch.status_code == 200 and stale_dispatch.json()["english_text"] is None
    else:
        assert stale_dispatch.status_code == 403
        assert stale_dispatch.json()["code"] == "voice_consent_required"
    assert providers_called == []
    assert await evidence(app, patient.user_id, kind) == old_evidence

    fresh = await reviewed_provider_terms(client, provider)
    assert fresh["reviewed_policy_fingerprint"] != reviewed["reviewed_policy_fingerprint"]
    fresh_grant = await client.put(path, headers=patient.headers, json={**proof, **fresh})
    assert fresh_grant.status_code == 200 and fresh_grant.json()["active_for_current_policy"]
    confirmed = await client.post(dispatch_path, headers=patient.headers, json=payload)
    assert confirmed.status_code == 200, confirmed.text
    assert providers_called == ["translation" if kind == "llm" else "transcription"]

    if kind == "voice":
        settings.audio_enabled = False
    else:
        settings.llm_url = ""
    unavailable = await client.put(path, headers=patient.headers, json={**proof, **fresh})
    assert unavailable.status_code == 409
    assert unavailable.json()["code"] == ("llm_unavailable" if kind == "llm" else "stt_unavailable")
    if kind == "voice":
        settings.stt_url = ""
    withdrawal = await client.put(path, headers=patient.headers, json={**proof, "enabled": False})
    assert withdrawal.status_code == 200 and not withdrawal.json()["active_for_current_policy"]
    record, events, actions = await evidence(app, patient.user_id, kind)
    assert record == (False, None, None, None)
    assert list(map(tuple, events)) == [
        (
            "granted",
            reviewed["reviewed_disclosure_version"],
            reviewed["reviewed_policy_fingerprint"],
        ),
        ("granted", fresh["reviewed_disclosure_version"], fresh["reviewed_policy_fingerprint"]),
        ("withdrawn", fresh["reviewed_disclosure_version"], fresh["reviewed_policy_fingerprint"]),
    ]
    assert actions.count(f"{kind}_consent_on") == 2
    assert actions.count(f"{kind}_consent_off") == 1
