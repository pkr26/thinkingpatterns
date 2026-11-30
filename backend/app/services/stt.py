"""Consent-gated speech-to-text and optional transcript translation.

Recorded audio may leave the server through this module. Provider calls
follow the same consent and transport boundaries as services.llm:

  * The caller (api/audio.py) only reaches this path with the feature
    flag on AND a consent record that matches the CURRENT policy
    fingerprint — enforced there, not trusted here.
  * Audio plaintext is held for the request and can be retried once on a
    transient provider error. It is never written to disk, object storage,
    the database, logs, or metrics; only its byte length is observed.
  * The provider URL is https-only (loopback http allowed in development
    exactly like MINDPATTERN_LLM_URL), redirects are refused, ambient
    proxy/CA configuration is ignored (trust_env=False), and responses
    are size-capped and wall-clock bounded.
  * Provider output is treated as hostile text: control characters are
    stripped and lengths are capped before anything is returned to the
    client.

English translation rides the EXISTING chat-completions client
(services/llm.py LLMAnalyzer) rather than a second audio pass: half the
provider cost, one consent surface, and the same bounded-POST guards.
Only transcripts with a recognized non-English source language are
eligible for translation. The original transcript stands on its own.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import math
import re
from dataclasses import dataclass

from ..config import Settings

logger = logging.getLogger("mindpattern.stt")

# Version of the disclosure copy the client shows in the voice-consent
# flow. Same GDPR Art. 7 standing as llm.LLM_DISCLOSURE_VERSION: bump it
# whenever the copy changes; it is folded into the policy fingerprint so
# a consent recorded against older copy goes inert until re-opt-in.
# v2 reflects the corrected upload timing and configured-provider retention
# disclosure. A v1 choice is historical evidence, not current authorization.
STT_DISCLOSURE_VERSION = "v2"

# A five-minute take transcribes in well under a minute on the providers
# this is pointed at, but the budget must cover a cold provider queue.
# Same double-bound structure as the LLM client: httpx per-I/O timeouts
# plus one asyncio wall-clock deadline that a byte-dripping peer cannot
# outlive.
STT_CONNECT_TIMEOUT_SECONDS = 5.0
STT_TOTAL_TIMEOUT_SECONDS = 120.0
# Retry a transient provider failure once, honoring Retry-After up to the
# ceiling and otherwise using the fixed backoff.
STT_RETRY_BACKOFF_SECONDS = 1.0
STT_RETRY_AFTER_CEILING_SECONDS = 5.0
STT_RETRYABLE_STATUS = frozenset({429, 500, 502, 503, 504})
# A transcript of a five-minute journal is a few KiB. One MiB leaves room
# for provider envelope changes while preventing a compromised endpoint
# from making an API worker buffer an arbitrarily large response.
STT_MAX_RESPONSE_BYTES = 1 * 1024 * 1024
# Journal-sized bounds on everything the provider returns or that we
# forward to translation — a transcript is entry text, nothing more.
MAX_TRANSCRIPT_CHARS = 100_000
MAX_TRANSLATION_INPUT_CHARS = 100_000
MAX_TRANSLATION_OUTPUT_CHARS = 100_000

_CONTROL_CHARS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")

# Server-side mime allowlist and the extension each implies. Mirrored in
# shared/audio_vectors.json (pinned by tests on both sides); the client's
# filename is never trusted — the extension is derived from THIS table.
MIME_TO_EXTENSION: dict[str, str] = {
    "audio/webm": ".webm",
    "audio/mp4": ".m4a",
    "audio/m4a": ".m4a",
    "audio/x-m4a": ".m4a",
    "audio/ogg": ".ogg",
    "audio/mpeg": ".mp3",
    "audio/wav": ".wav",
}
ALLOWED_AUDIO_MIMES = frozenset(MIME_TO_EXTENSION)


def normalize_mime(raw: str) -> str:
    """Strip codec parameters ('audio/webm;codecs=opus' → 'audio/webm')."""
    return raw.split(";", 1)[0].strip().lower()


# Provider language strings → ISO 639-1. Whisper's verbose_json returns
# full names ("spanish"); gpt-4o-transcribe returns codes. Two-letter
# values pass through; unknown names leave language=None and preserve
# the original text without translation. Pinned by
# shared/audio_vectors.json.
LANGUAGE_NAME_TO_ISO: dict[str, str] = {
    "afrikaans": "af",
    "albanian": "sq",
    "amharic": "am",
    "arabic": "ar",
    "armenian": "hy",
    "azerbaijani": "az",
    "basque": "eu",
    "belarusian": "be",
    "bengali": "bn",
    "bosnian": "bs",
    "bulgarian": "bg",
    "catalan": "ca",
    "chinese": "zh",
    "croatian": "hr",
    "czech": "cs",
    "danish": "da",
    "dutch": "nl",
    "english": "en",
    "estonian": "et",
    "finnish": "fi",
    "french": "fr",
    "galician": "gl",
    "german": "de",
    "greek": "el",
    "gujarati": "gu",
    "hebrew": "he",
    "hindi": "hi",
    "hungarian": "hu",
    "icelandic": "is",
    "indonesian": "id",
    "italian": "it",
    "japanese": "ja",
    "javanese": "jv",
    "kannada": "kn",
    "kazakh": "kk",
    "khmer": "km",
    "korean": "ko",
    "lao": "lo",
    "latvian": "lv",
    "lithuanian": "lt",
    "macedonian": "mk",
    "malay": "ms",
    "malayalam": "ml",
    "maltese": "mt",
    "marathi": "mr",
    "myanmar": "my",
    "nepali": "ne",
    "norwegian": "no",
    "pashto": "ps",
    "persian": "fa",
    "polish": "pl",
    "portuguese": "pt",
    "punjabi": "pa",
    "romanian": "ro",
    "russian": "ru",
    "serbian": "sr",
    "sinhala": "si",
    "slovak": "sk",
    "slovenian": "sl",
    "somali": "so",
    "spanish": "es",
    "swahili": "sw",
    "swedish": "sv",
    "tagalog": "tl",
    "tajik": "tg",
    "tamil": "ta",
    "telugu": "te",
    "thai": "th",
    "turkish": "tr",
    "ukrainian": "uk",
    "urdu": "ur",
    "uzbek": "uz",
    "vietnamese": "vi",
    "welsh": "cy",
    "yiddish": "yi",
    "yoruba": "yo",
}

# ISO 639-1 identifiers from the Library of Congress language code registry.
# https://www.loc.gov/standards/iso639-2/ISO-639-2_utf-8.txt
# Keep transcription's existing metadata format, but do not send text to a
# second provider based on an unrecognized two-letter code.
_ISO_639_1_CODES = frozenset(
    """
    aa ab ae af ak am an ar as av ay az ba be bg bi bm bn bo br bs ca ce
    ch co cr cs cu cv cy da de dv dz ee el en eo es et eu fa ff fi fj fo
    fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik
    io is it iu ja jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb
    lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl
    nn no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw sa sc
    sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl
    tn to tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu
    """.split()
)


def normalize_language(raw: str) -> str | None:
    """Provider language string → ISO 639-1, or None when unrecognized."""
    value = raw.strip().lower()
    if not value:
        return None
    if len(value) == 2 and value.isalpha():
        return value
    return LANGUAGE_NAME_TO_ISO.get(value)


def processing_policy_fingerprint(settings: Settings) -> str | None:
    """Stable, non-secret identity of the configured STT policy.

    Same construction and rationale as llm.processing_policy_fingerprint:
    a boolean consent cannot survive an operator switching STT vendors,
    endpoints, models, or retention terms. Includes the disclosure
    version so re-worded consent copy invalidates persisted consent even
    when the operator forgets to bump MINDPATTERN_STT_POLICY_VERSION.
    """
    if not settings.stt_url.strip():
        return None
    policy = {
        "url": settings.stt_url.strip().rstrip("/"),
        "model": settings.stt_model,
        "provider": settings.stt_provider_name.strip(),
        "retention": settings.stt_data_retention.strip(),
        "version": settings.stt_policy_version.strip(),
        "disclosure": STT_DISCLOSURE_VERSION,
    }
    encoded = json.dumps(policy, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def consent_is_current(user, settings: Settings) -> bool:
    """Whether this user has accepted the current STT policy exactly."""
    current = processing_policy_fingerprint(settings)
    return bool(
        current
        and user.voice_consent
        and user.voice_consent_disclosure == STT_DISCLOSURE_VERSION
        and user.voice_consent_policy == current
    )


@dataclass
class TranscriptionResult:
    text: str
    language_iso: str | None
    language_raw: str


def _clean_transcript(raw: object) -> str:
    """Provider output → bounded, control-free text ('' when absent)."""
    if not isinstance(raw, str):
        return ""
    text = _CONTROL_CHARS.sub(" ", raw).strip()
    return text[:MAX_TRANSCRIPT_CHARS]


class SpeechToText:
    """One bounded round-trip to an OpenAI-compatible transcription API."""

    name = "stt"

    def __init__(
        self,
        url: str,
        api_key: str,
        model: str = "whisper-1",
        total_timeout_seconds: float = STT_TOTAL_TIMEOUT_SECONDS,
    ) -> None:
        self.url = url.rstrip("/")
        self.api_key = api_key
        self.model = model
        self.total_timeout_seconds = float(total_timeout_seconds)

    async def _post_audio(self, files: dict, data: dict) -> dict:
        """Stream a capped transcription response under a true deadline.

        The same guard set as LLMAnalyzer._post_async (see the module
        docstring there): per-I/O timeouts + one wall-clock budget,
        no redirects, no ambient proxies/CAs, content-length pre-check
        and decoded-byte cap so a deceptive or compressed response
        cannot exceed the contract.
        """
        import httpx  # imported lazily; keeps the dependency off the unit-test path

        timeout = httpx.Timeout(
            connect=STT_CONNECT_TIMEOUT_SECONDS,
            read=self.total_timeout_seconds,
            write=self.total_timeout_seconds,
            pool=self.total_timeout_seconds,
        )
        response_bytes = bytearray()
        async with asyncio.timeout(self.total_timeout_seconds):
            async with httpx.AsyncClient(
                timeout=timeout,
                follow_redirects=False,
                trust_env=False,
            ) as client:
                async with client.stream(
                    "POST",
                    f"{self.url}/audio/transcriptions",
                    files=files,
                    data=data,
                    headers={"Authorization": f"Bearer {self.api_key}"},
                ) as response:
                    response.raise_for_status()
                    content_length = response.headers.get("content-length")
                    if content_length is not None:
                        try:
                            declared_length = int(content_length)
                        except ValueError as exc:
                            raise ValueError("STT response has invalid Content-Length") from exc
                        if declared_length < 0 or declared_length > STT_MAX_RESPONSE_BYTES:
                            raise ValueError("STT response exceeds size limit")
                    async for chunk in response.aiter_bytes(chunk_size=64 * 1024):
                        if len(response_bytes) + len(chunk) > STT_MAX_RESPONSE_BYTES:
                            raise ValueError("STT response exceeds size limit")
                        response_bytes.extend(chunk)
        body = json.loads(response_bytes)
        if not isinstance(body, dict):
            raise ValueError("STT response must be a JSON object")
        return body

    async def _post_audio_with_retry(self, files: dict, data: dict) -> dict:
        """One bounded retry on a transient upstream refusal (429/5xx).

        A second failure propagates — the route maps every upstream
        failure to one 502 outcome for the client either way.
        """
        import httpx  # lazy, mirrors _post_audio

        for attempt in (0, 1):
            try:
                return await self._post_audio(files, data)
            except httpx.HTTPStatusError as exc:
                status = exc.response.status_code
                if attempt == 0 and status in STT_RETRYABLE_STATUS:
                    retry_after = exc.response.headers.get("retry-after")
                    try:
                        delay = min(float(retry_after), STT_RETRY_AFTER_CEILING_SECONDS)
                    except (TypeError, ValueError):
                        delay = 0.0
                    if math.isnan(delay):
                        delay = 0.0
                    await asyncio.sleep(max(delay, STT_RETRY_BACKOFF_SECONDS))
                    continue
                raise
        # Unreachable in practice (attempt 1 either returns or raises), but
        # the exhaustiveness is explicit, never a None-shaped dict.
        raise RuntimeError("stt retry loop exhausted")

    async def transcribe(self, audio: bytes, mime: str) -> TranscriptionResult:
        """Transcribe in the spoken language; the provider detects it.

        ``whisper-1`` answers the detected language only under
        ``verbose_json``; the ``gpt-4o-transcribe`` family includes it in
        the plain ``json`` shape. Both shapes are accepted — only the
        ``text`` and ``language`` fields are read.
        """
        normalized = normalize_mime(mime)
        if normalized not in ALLOWED_AUDIO_MIMES:
            raise ValueError(f"unsupported audio mime {normalized!r}")
        extension = MIME_TO_EXTENSION[normalized]
        response_format = "json" if self.model.startswith("gpt-4o") else "verbose_json"
        body = await self._post_audio_with_retry(
            files={"file": (f"recording{extension}", audio, normalized)},
            data={"model": self.model, "response_format": response_format},
        )
        # 2026-09-29 deep audit (LOW): a hostile provider could return a
        # ~1 MiB "language" string (only the response cap bounded it);
        # every sibling output is capped — this one now too.
        language_raw = str(body.get("language") or "").strip().lower()[:64]
        return TranscriptionResult(
            text=_clean_transcript(body.get("text")),
            language_iso=normalize_language(language_raw),
            language_raw=language_raw or "unknown",
        )


_TRANSLATE_SYSTEM_PROMPT = (
    "You are a translation engine for personal journal entries. Translate "
    "the user's text into plain, natural English. Preserve the original "
    "meaning and tone; do not summarize, embellish, answer, or comment. "
    "Return ONLY the translation as plain text."
)


def translation_input_allowed(text: str, source_lang: str | None) -> bool:
    """Admit only bounded, nonempty text with a recognized non-English language."""
    primary_language = (source_lang or "").partition("-")[0].lower()
    return bool(
        primary_language in _ISO_639_1_CODES
        and primary_language != "en"
        and len(text) <= MAX_TRANSLATION_INPUT_CHARS
        and text.strip()
    )


async def translate_to_english(
    settings: Settings, text: str, source_lang: str | None
) -> str | None:
    """English translation of transcript text via the existing LLM client.

    Ineligible input or an unconfigured endpoint returns None.
    Reuses LLMAnalyzer's bounded POST unchanged — the request is thread-
    offloaded because that seam is synchronous by design (the analysis
    worker contract); failures log and return None rather than failing
    the transcription, which stands on its own.
    """
    if not settings.llm_url.strip() or not translation_input_allowed(text, source_lang):
        return None
    from .llm import LLMAnalyzer

    analyzer = LLMAnalyzer(settings.llm_url, settings.llm_api_key, settings.llm_model)
    payload = {
        "model": settings.llm_model,
        "max_tokens": min(4096, max(512, len(text) // 2 + 256)),
        "temperature": 0.0,
        "messages": [
            {"role": "system", "content": _TRANSLATE_SYSTEM_PROMPT},
            {
                "role": "user",
                "content": json.dumps({"source_language": source_lang, "text": text}),
            },
        ],
    }
    try:
        body = await asyncio.to_thread(analyzer._post, payload)
        choice = body["choices"][0]
        if choice.get("finish_reason") != "stop":
            logger.warning("transcript translation was incomplete; returning untranslated")
            return None
        content = choice["message"]["content"]
    except Exception:  # noqa: BLE001 — translation is a degraded-mode extra
        logger.warning("transcript translation failed; returning untranslated")
        return None
    if isinstance(content, str) and len(content) > MAX_TRANSLATION_OUTPUT_CHARS:
        return None
    cleaned = _clean_transcript(content)
    if len(cleaned) > MAX_TRANSLATION_OUTPUT_CHARS:
        return None
    return cleaned or None


def get_stt(settings: Settings) -> SpeechToText | None:
    """The configured transcription client, or None (feature off).

    Same standing as llm.get_enricher: an unset URL means the deployment
    has no STT path, and per-user consent cannot turn one on.
    """
    if settings.stt_url.strip():
        return SpeechToText(
            settings.stt_url,
            settings.stt_api_key,
            settings.stt_model,
            total_timeout_seconds=settings.stt_timeout_seconds,
        )
    return None


def translation_dispatch_allowed(user, settings: Settings) -> bool:
    """Whether this account has consent for the configured translation provider."""
    from .llm import consent_is_current

    return consent_is_current(user, settings)
