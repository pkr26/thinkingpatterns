"""Provider and consent contracts exercised without network I/O."""

from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path

import httpx
import pytest

from app.services import stt
from app.services.llm import LLMAnalyzer

VECTORS = Path(__file__).resolve().parents[2] / "shared" / "audio_vectors.json"
PROVIDER_URL = "https://speech.example.test/v1/providerX"
RESPONSE_BYTES = 1024 * 1024


def test_provider_language_names_match_the_released_vectors():
    language_names = json.loads(VECTORS.read_text())["language_normalization"]["map"]
    for name, code in language_names.items():
        assert stt.normalize_language(f" {name.upper()} ") == code, name


async def test_public_transcription_maps_each_supported_mime_to_the_provider(monkeypatch):
    mimes = json.loads(VECTORS.read_text())["mime_types"]

    async def record(files, data):
        assert files == {"file": (f"recording{extension}", b"audio", mime)}
        assert data == {"model": "whisper-1", "response_format": "verbose_json"}
        return {"text": "Hello world", "language": "English"}

    client = stt.SpeechToText(PROVIDER_URL, "test-key")
    assert client.name == "stt"
    monkeypatch.setattr(client, "_post_audio", record)
    for mime, extension in mimes.items():
        if mime == "notes":
            continue
        result = await client.transcribe(b"audio", f" {mime.upper()};a=1;b=2 ")
        assert result.text == "Hello world"
        assert result.language_iso == "en"


def test_consent_fingerprint_preserves_the_stored_policy_identity(settings):
    settings.stt_url = f" {PROVIDER_URL}/ "
    settings.stt_model = "whisper-1"
    settings.stt_provider_name = " Example Speech "
    settings.stt_data_retention = " no retention "
    settings.stt_policy_version = " 2026-11 "
    policy = (
        b'{"disclosure":"v2","model":"whisper-1","provider":"Example Speech",'
        b'"retention":"no retention","url":"https://speech.example.test/v1/providerX",'
        b'"version":"2026-11"}'
    )
    assert stt.processing_policy_fingerprint(settings) == hashlib.sha256(policy).hexdigest()


@pytest.fixture
def provider_transport(monkeypatch):
    original_client = httpx.AsyncClient
    original_stream = httpx.Response.aiter_bytes

    async def bounded_stream(response, chunk_size):
        assert chunk_size == 64 * 1024
        async for chunk in original_stream(response, chunk_size=chunk_size):
            yield chunk

    def route(handler, *, seconds=120.0):
        def client(**kwargs):
            assert kwargs["follow_redirects"] is False
            assert kwargs["trust_env"] is False
            assert kwargs["timeout"].as_dict() == {
                "connect": 5.0,
                "read": seconds,
                "write": seconds,
                "pool": seconds,
            }
            return original_client(transport=httpx.MockTransport(handler), **kwargs)

        monkeypatch.setattr(httpx, "AsyncClient", client)
        monkeypatch.setattr(httpx.Response, "aiter_bytes", bounded_stream)

    return route


async def test_transcription_posts_a_bounded_request(provider_transport):
    def respond(request):
        assert request.method == "POST"
        assert request.url == f"{PROVIDER_URL}/audio/transcriptions"
        assert request.headers["authorization"] == "Bearer test-key"
        for field in (
            b'name="model"\r\n\r\ngpt-4o-mini-transcribe',
            b'name="response_format"\r\n\r\njson',
            b'name="file"; filename="recording.webm"',
            b"Content-Type: audio/webm\r\n\r\naudio",
        ):
            assert field in request.content
        return httpx.Response(200, json={"text": "a" * 100_001, "language": "b" * 65})

    provider_transport(respond, seconds=7.25)
    client = stt.SpeechToText(
        f"{PROVIDER_URL}/", "test-key", "gpt-4o-mini-transcribe", total_timeout_seconds=7.25
    )
    result = await client.transcribe(b"audio", "audio/webm")
    assert result.text == "a" * 100_000
    assert result.language_raw == "b" * 64
    assert result.language_iso is None


@pytest.mark.parametrize("declared_length", [None, str(RESPONSE_BYTES)])
async def test_transcription_accepts_exactly_the_response_limit(
    provider_transport, declared_length
):
    body = b'{"text":"Hello"}'
    headers = {} if declared_length is None else {"Content-Length": declared_length}
    body += b" " * (RESPONSE_BYTES - len(body))
    provider_transport(lambda request: httpx.Response(200, content=body, headers=headers))
    result = await stt.SpeechToText(PROVIDER_URL, "test-key").transcribe(b"audio", "audio/webm")
    assert result.text == "Hello"
    assert result.language_raw == "unknown"
    assert result.language_iso is None


@pytest.mark.parametrize(
    ("declared_length", "body", "message"),
    [
        ("false", b"{}", "STT response has invalid Content-Length"),
        ("-1", b"{}", "STT response exceeds size limit"),
        (str(RESPONSE_BYTES + 1), b"{}", "STT response exceeds size limit"),
        ("1", b" " * (RESPONSE_BYTES + 1), "STT response exceeds size limit"),
    ],
)
async def test_transcription_rejects_invalid_response_lengths(
    provider_transport, declared_length, body, message
):
    provider_transport(
        lambda request: httpx.Response(
            200, content=body, headers={"Content-Length": declared_length}
        )
    )
    with pytest.raises(ValueError, match=f"^{re.escape(message)}$"):
        await stt.SpeechToText(PROVIDER_URL, "test-key").transcribe(b"audio", "audio/webm")


@pytest.mark.parametrize("body", [b"", b"[]", b"null"])
async def test_transcription_rejects_missing_json_object(provider_transport, body):
    provider_transport(lambda request: httpx.Response(200, content=body))
    if body:
        expected_error = pytest.raises(ValueError, match=r"^STT response must be a JSON object$")
    else:
        expected_error = pytest.raises(json.JSONDecodeError)
    with expected_error:
        await stt.SpeechToText(PROVIDER_URL, "test-key").transcribe(b"audio", "audio/webm")


async def test_transcription_rejects_unsupported_audio_before_dispatch(monkeypatch):
    async def post(files, data):
        pytest.fail("an unsupported MIME must never reach the provider")

    client = stt.SpeechToText(PROVIDER_URL, "test-key")
    monkeypatch.setattr(client, "_post_audio", post)
    with pytest.raises(ValueError, match=r"^unsupported audio mime 'application/octet-stream'$"):
        await client.transcribe(b"audio", "application/octet-stream")


@pytest.mark.parametrize(
    ("status", "retry_after", "expected_delays"),
    [
        (429, "3", [3.0]),
        (500, None, [1.0]),
        (502, "tomorrow", [1.0]),
        (502, "NaN", [1.0]),
        (503, "20", [5.0]),
        (504, "0", [1.0]),
        (501, "3", []),
        (505, "3", []),
    ],
)
async def test_transcription_retries_at_most_once(
    monkeypatch, status, retry_after, expected_delays
):
    delays = []
    attempts = []

    async def wait(delay):
        delays.append(delay)

    async def post(files, data):
        attempts.append(status)
        request = httpx.Request("POST", PROVIDER_URL)
        headers = {} if retry_after is None else {"Retry-After": retry_after}
        response = httpx.Response(status, headers=headers, request=request)
        response.raise_for_status()

    client = stt.SpeechToText(PROVIDER_URL, "test-key")
    monkeypatch.setattr(client, "_post_audio", post)
    monkeypatch.setattr(stt.asyncio, "sleep", wait)
    with pytest.raises(httpx.HTTPStatusError) as result:
        await client.transcribe(b"audio", "audio/webm")
    assert result.value.response.status_code == status
    assert delays == expected_delays
    assert len(attempts) == 1 + len(expected_delays)


@pytest.mark.parametrize("language", ["es", "es-MX"])
async def test_translation_posts_bounded_text_with_language_context(
    settings, monkeypatch, language
):
    settings.llm_url = "https://translation.example.test/v1"
    settings.llm_model = "test-translator"
    text = " Un día tranquilo. " * 80 + "Sí."

    async def post(self, payload):
        assert payload["model"] == "test-translator"
        assert payload["max_tokens"] == len(text) // 2 + 256
        assert payload["temperature"] == 0.0
        system, user = payload["messages"]
        assert system == {
            "role": "system",
            "content": (
                "You are a translation engine for personal journal entries. Translate "
                "the user's text into plain, natural English. Preserve the original "
                "meaning and tone; do not summarize, embellish, answer, or comment. "
                "Return ONLY the translation as plain text."
            ),
        }
        assert user["role"] == "user"
        assert json.loads(user["content"]) == {"source_language": language, "text": text}
        return {"choices": [{"finish_reason": "stop", "message": {"content": " A quiet day. "}}]}

    monkeypatch.setattr(LLMAnalyzer, "_post_async", post)
    assert await stt.translate_to_english(settings, text, language) == "A quiet day."


@pytest.mark.parametrize(("chars", "token_limit"), [(10, 512), (100_000, 4096)])
async def test_translation_keeps_provider_token_budget_within_supported_bounds(
    settings, monkeypatch, chars, token_limit
):
    settings.llm_url = "https://translation.example.test/v1"
    transcript = "a" * chars

    async def post(self, payload):
        assert payload["max_tokens"] == token_limit
        assert json.loads(payload["messages"][1]["content"])["text"] == transcript
        return {"choices": [{"finish_reason": "stop", "message": {"content": "A quiet day."}}]}

    monkeypatch.setattr(LLMAnalyzer, "_post_async", post)
    assert await stt.translate_to_english(settings, transcript, "es") == "A quiet day."


@pytest.mark.parametrize(
    ("padding", "accepted"),
    [pytest.param(" ", True, id="at-limit"), pytest.param("  ", False, id="over-limit")],
)
async def test_translation_applies_output_limit_before_whitespace_cleanup(
    settings, monkeypatch, padding, accepted
):
    settings.llm_url = "https://translation.example.test/v1"
    # Both replies clean to the same text. Only their raw lengths differ.
    translation = "a" * 99_999

    async def post(self, payload):
        return {
            "choices": [{"finish_reason": "stop", "message": {"content": translation + padding}}]
        }

    monkeypatch.setattr(LLMAnalyzer, "_post_async", post)
    result = await stt.translate_to_english(settings, "Un día tranquilo.", "es")
    assert result == (translation if accepted else None)


async def test_translation_skips_ineligible_and_unconfigured_input(settings, monkeypatch):
    async def post(self, payload):
        pytest.fail("translation must skip the provider")

    monkeypatch.setattr(LLMAnalyzer, "_post_async", post)
    assert await stt.translate_to_english(settings, "Un día tranquilo.", "es") is None
    settings.llm_url = "https://translation.example.test/v1"
    assert await stt.translate_to_english(settings, " \n ", "es") is None
    assert await stt.translate_to_english(settings, "x" * 100_001, "es") is None
    for language in ("en", "en-US", "zz", None):
        assert await stt.translate_to_english(settings, "Private transcript", language) is None


@pytest.mark.parametrize(
    ("failure", "warning"),
    [
        (None, "transcript translation was incomplete; returning untranslated"),
        (
            RuntimeError("provider failure with private text"),
            "transcript translation failed; returning untranslated",
        ),
    ],
)
async def test_translation_reports_failures_without_logging_transcript(
    settings, monkeypatch, caplog, failure, warning
):
    settings.llm_url = "https://translation.example.test/v1"

    async def post(self, payload):
        if failure is not None:
            raise failure
        return {"choices": [{"finish_reason": "length"}]}

    monkeypatch.setattr(LLMAnalyzer, "_post_async", post)
    assert await stt.translate_to_english(settings, "private text", "es") is None
    assert caplog.record_tuples == [("mindpattern.stt", 30, warning)]
