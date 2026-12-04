"""API request/response schemas."""

from __future__ import annotations

import base64
from datetime import date, datetime
from typing import TYPE_CHECKING, Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

if TYPE_CHECKING:
    from .models import Entry

USERNAME_PATTERN = r"^[a-zA-Z0-9_.-]{3,64}$"
CLIENT_ID_PATTERN = r"^[A-Za-z0-9_-]{1,64}$"


class StrictRequestModel(BaseModel):
    """Reject unknown request fields so a misspelling cannot silently discard part of a
    write.
    """

    model_config = ConfigDict(extra="forbid")


# Hard request-size ceilings (defense against memory-exhaustion DoS).
# b64(16 bytes) = 24 chars for salts; b64(32 bytes) = 44 chars for keys;
# entries are journal-sized text, so ~1 MiB of decoded envelope is generous.
MAX_SALT_B64 = 128
MAX_VERIFIER_B64 = 64
MAX_DATA_KEY_B64 = 44  # b64(32 bytes) exactly — the endpoint enforces KEY_SIZE
MAX_BLOB_B64 = 1_500_000  # ~1.07 MiB decoded
# Base64-encoded state can exceed the decoded byte limit. The route also enforces the
# deployment's configured storage limit.
from .config import MAX_USER_BLOB_BYTES as _MAX_USER_BLOB_BYTES  # noqa: E402

MAX_STATE_BLOB_B64 = (_MAX_USER_BLOB_BYTES // 3 + 1) * 4  # b64 of the ceiling

# A wrapped data key is 60 decoded bytes including its nonce and authentication tag.
MAX_WRAPPED_DATA_KEY_B64 = 128


class RegisterRequest(StrictRequestModel):
    username: str = Field(pattern=USERNAME_PATTERN)
    salt: str = Field(min_length=1, max_length=MAX_SALT_B64)  # b64, exactly 16 decoded bytes
    verifier: str = Field(
        min_length=1, max_length=MAX_VERIFIER_B64
    )  # b64, exactly 32 decoded bytes
    # Affirmative, versioned minimum-age gate; the backend stores only this
    # version and server time, never a date of birth.
    age_attestation: Literal["minimum_age_confirmed_v1"]
    # V2 registration supplies the client KDF parameters and opaque wrapped data key
    # together.
    kdf_params: object | None = None
    wrapped_data_key: str | None = Field(
        default=None, min_length=1, max_length=MAX_WRAPPED_DATA_KEY_B64
    )


class LoginRequest(StrictRequestModel):
    username: str = Field(pattern=USERNAME_PATTERN)
    verifier: str = Field(min_length=1, max_length=MAX_VERIFIER_B64)
    # A login that receives totp_required can retry with an authenticator or recovery code.
    totp_code: str | None = Field(default=None, min_length=6, max_length=16)


class TokenResponse(BaseModel):
    token: str
    user_id: str
    expires_in: int
    role: str = "user"
    key_scheme: str = "v1"
    mfa_enrollment_required: bool = False


class KeyEnvelopeResponse(BaseModel):
    """GET /auth/key-envelope — everything a v2 client needs to unwrap its
    random data key locally after login (the KEK input never exists
    server-side, so this response is safe to hand to the authenticated
    account). v1 accounts answer key_scheme="v1" with null envelope
    fields: the legacy password-derived flow, plus a hint that the client
    MAY offer the POST /account/key-envelope/upgrade path."""

    key_scheme: str
    salt: str
    kdf_params: dict[str, int | str] | None = None
    wrapped_data_key: str | None = None


class SaltLookupRequest(StrictRequestModel):
    # No username pattern here, deliberately: any probe string (including
    # hostile-looking ones) must reach the decoy path — a 422 for invalid
    # formats would itself be an existence oracle. Body-size caps bound it.
    username: str = Field(min_length=1, max_length=128)


class SaltResponse(BaseModel):
    salt: str


class EntryCreate(StrictRequestModel):
    client_entry_id: str = Field(pattern=CLIENT_ID_PATTERN)
    blob: str = Field(min_length=1, max_length=MAX_BLOB_B64)  # b64 envelope
    entry_date: date
    # The authenticated data for a newly created entry binds generation one.
    content_version: int = Field(default=1, ge=1, le=2**63 - 1)


class AudioAttachmentMeta(BaseModel):
    """Recording availability and expiry metadata for patient and therapist entry
    listings.
    """

    attachment_id: str
    expires_at: datetime


class EntryReplace(StrictRequestModel):
    """Replace an entry under its existing client ID. For version-bound ciphertext, send
    the stored content_version plus one. A concurrent edit returns 409
    version_conflict. Legacy clients may omit the version. Changed content still
    advances it.
    """

    blob: str = Field(min_length=1, max_length=MAX_BLOB_B64)
    entry_date: date
    content_version: int | None = Field(default=None, ge=1, le=2**63 - 1)


class EntryOut(BaseModel):
    id: str
    client_entry_id: str
    blob: str
    entry_date: date
    received_at: datetime
    # Clients can compare the bound generation with their per-entry high-water mark.
    content_version: int = 1
    # Expose recording metadata only for an available, unexpired attachment.
    audio: AudioAttachmentMeta | None = None


class ProcessingSessionRequest(StrictRequestModel):
    data_key: str = Field(min_length=1, max_length=MAX_DATA_KEY_B64)  # b64, exactly 32 bytes


class ProcessingSessionResponse(BaseModel):
    session_token: str
    expires_in: int


class RekeyConsentWrap(StrictRequestModel):
    consent_id: str = Field(pattern=r"^[0-9a-f]{32}$")
    therapist_wrap_pub_key: str = Field(min_length=1, max_length=256)
    ephemeral_pub: str = Field(min_length=1, max_length=256)
    wrapped_key: str = Field(min_length=1, max_length=128)


class RekeyRequest(StrictRequestModel):
    """Persist this exact payload until the atomic rotation is confirmed."""

    operation_id: str = Field(
        pattern=r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
    )
    new_salt: str = Field(min_length=1, max_length=MAX_SALT_B64)
    new_verifier: str = Field(min_length=1, max_length=MAX_VERIFIER_B64)
    new_wrapped_data_key: str | None = Field(
        default=None, min_length=1, max_length=MAX_WRAPPED_DATA_KEY_B64
    )
    new_kdf_params: object | None = None
    consent_wraps: list[RekeyConsentWrap] = Field(default_factory=list, max_length=1000)


class RekeyResponse(BaseModel):
    """Counts of entries and other encrypted records processed during data-key rotation."""

    entries: int
    insights: int
    measures: int
    audio: int = 0
    recovery_invalidated: bool = False
    credential_rotated: bool = True
    operation_id: str | None = None
    consents_rewrapped: int = 0


class RecomputeResponse(BaseModel):
    phase: str
    active_days: int
    streak: int
    days_remaining: int
    patterns_stored: int
    question_stored: bool
    analyzer: str  # "none" (baseline) | "brain" | "llm" | "local" (local-recompute)
    # v2 mini-brain lifecycle counters (absent/0 for old clients is fine).
    patterns_new: int = 0
    patterns_fading: int = 0
    # Clients compare this generation with the value embedded in the encrypted patterns
    # payload.
    state_seq: int = 0


class AccountDeleteRequest(StrictRequestModel):
    """Account destruction requires the password-equivalent credential —
    a stolen bearer token alone must not be able to erase a journal."""

    verifier: str | None = Field(default=None, min_length=1, max_length=MAX_VERIFIER_B64)


StepUpAction = Literal[
    "account_delete",
    "llm_consent",
    "voice_consent",
    "sharing_grant",
    "sharing_revoke",
    "sharing_rewrap",
    "sharing_voice",
]


class StepUpRequest(StrictRequestModel):
    verifier: str = Field(min_length=1, max_length=MAX_VERIFIER_B64)
    action: StepUpAction


class StepUpResponse(BaseModel):
    proof: str
    action: StepUpAction
    expires_in: int


class CredentialRotateRequest(StrictRequestModel):
    """Legacy credential-only rotation request. The endpoint returns 409. Use the
    account's atomic password or credential-and-data-key rotation flow.
    """

    verifier: str = Field(min_length=1, max_length=MAX_VERIFIER_B64)
    new_salt: str = Field(min_length=1, max_length=MAX_SALT_B64)
    new_verifier: str = Field(min_length=1, max_length=MAX_VERIFIER_B64)


class PasswordChangeRequest(StrictRequestModel):
    """Replace the password credential and envelope together. Wrap the account's current
    data key with the new password so stored ciphertext and therapist wraps remain
    usable. A v1 account can migrate by wrapping its existing data key.
    """

    verifier: str = Field(min_length=1, max_length=MAX_VERIFIER_B64)
    new_salt: str = Field(min_length=1, max_length=MAX_SALT_B64)
    new_verifier: str = Field(min_length=1, max_length=MAX_VERIFIER_B64)
    # Optional: defaults to keeping the account's current params blob (a
    # pure password change usually keeps the KDF; an explicit blob is how
    # a client UPGRADES its cost parameters together with the password).
    new_kdf_params: object | None = None
    wrapped_data_key: str = Field(min_length=1, max_length=MAX_WRAPPED_DATA_KEY_B64)


class RecoverySetupRequest(StrictRequestModel):
    """PUT /account/recovery — create/replace the recovery envelope.

    Under the required v2 enrollment scheme, the verifier is a
    domain-separated HKDF output from the random recovery key; the raw key
    that opens wrapped_key never leaves the client. The server stores only
    the verifier's scrypt hash and the opaque client-sealed data-key copy.
    Setup additionally requires the PASSWORD verifier proof.
    """

    password_verifier: str = Field(min_length=1, max_length=MAX_VERIFIER_B64)
    verifier: str = Field(min_length=1, max_length=MAX_VERIFIER_B64)
    wrapped_key: str = Field(min_length=1, max_length=MAX_WRAPPED_DATA_KEY_B64)
    # Existing kits identify their verifier scheme. New enrollment requires v2.
    scheme: Literal["v1", "v2"]


class RecoveryStatusResponse(BaseModel):
    enabled: bool
    set_at: datetime | None = None
    scheme: Literal["v1", "v2"]


class RecoveryLoginRequest(StrictRequestModel):
    """POST /auth/recover — username + the scheme-appropriate verifier.

    scheme "v2": verifier = HKDF(recovery_key, "…/recovery-verifier/v2")
    (the raw key never leaves the device). scheme "v1" is accepted only
    for an already-enrolled legacy kit. The scheme is mandatory, and every
    mismatch returns the same invalid_credentials response as a bad proof.
    """

    username: str = Field(min_length=1, max_length=64)
    verifier: str = Field(min_length=1, max_length=MAX_VERIFIER_B64)
    scheme: Literal["v1", "v2"]


class RecoveryLoginResponse(BaseModel):
    username: str | None = None
    token: str
    user_id: str
    expires_in: int
    role: str = "user"
    # Same additive contract as TokenResponse: which client crypto flow
    # the account is on.
    key_scheme: str = "v1"
    # The client-sealed data-key copy: only the recovery key opens it.
    recovery_wrapped_data_key: str
    recovery_scheme: Literal["v1", "v2"] = "v1"


class RecoveryPasswordResetRequest(StrictRequestModel):
    """PUT /account/recovery/password — set a brand-new password using the
    RECOVERY key as the proof (the old password is unknown by definition).

    Same swap as PUT /account/password (salt + scrypt verifier + data-key
    envelope, one transaction, epoch bump) with the same X-Processing-Token
    possession probe — the popped key must authenticate stored ciphertext,
    so a recovery key alone can never overwrite the envelope with garbage.
    """

    proof: str = Field(min_length=1, max_length=MAX_VERIFIER_B64)
    new_salt: str = Field(min_length=1, max_length=MAX_SALT_B64)
    new_verifier: str = Field(min_length=1, max_length=MAX_VERIFIER_B64)
    new_kdf_params: object | None = None
    wrapped_data_key: str = Field(min_length=1, max_length=MAX_WRAPPED_DATA_KEY_B64)


class KeyEnvelopeUpgradeRequest(StrictRequestModel):
    """POST /account/key-envelope/upgrade — v1 -> v2 self-service migration.

    After a v1 client unlocks locally (it holds the data key), it MAY wrap
    that SAME random-or-derived key under the password-derived KEK and
    upload the envelope, flipping the account to key_scheme="v2". From
    then on password changes are O(1). Verifier-gated (password
    re-authentication, like every destructive lifecycle action) AND
    possession-gated: the X-Processing-Token header must carry a live
    session whose key authenticates the account's stored ciphertext —
    the server cannot otherwise distinguish "the real data key" from any
    32 bytes.
    """

    kdf_params: object | None = None
    wrapped_data_key: str = Field(min_length=1, max_length=MAX_WRAPPED_DATA_KEY_B64)


class TotpSetupRequest(StrictRequestModel):
    """Begin required therapist TOTP enrollment.

    Verifier-re-authenticated like every credential lifecycle action: a
    stolen bearer must not be able to arm a second factor on the account.
    The returned secret is PENDING until the confirm endpoint proves the
    authenticator holds it.
    """

    verifier: str = Field(min_length=1, max_length=MAX_VERIFIER_B64)


class TotpConfirmRequest(StrictRequestModel):
    """Enable (or disable) TOTP by proving possession of the authenticator."""

    verifier: str = Field(min_length=1, max_length=MAX_VERIFIER_B64)
    code: str = Field(min_length=6, max_length=6, pattern=r"^\d{6}$")


class TotpSetupResponse(BaseModel):
    # base32, exactly what an authenticator app takes for manual entry.
    secret_base32: str
    # otpauth:// URI for apps that accept it; the portal renders both as
    # copyable text (no QR dependency).
    otpauth_uri: str


class TotpEnableResponse(BaseModel):
    """Recovery codes returned once when authenticator enrollment succeeds. Store them
    before closing the response.
    """

    backup_codes: list[str]
    session: TokenResponse


class _ProviderConsentRequest(StrictRequestModel):
    enabled: bool
    verifier: str | None = Field(default=None, min_length=1, max_length=MAX_VERIFIER_B64)
    reviewed_policy_fingerprint: str | None = Field(
        default=None, min_length=64, max_length=64, pattern=r"^[0-9a-f]{64}$"
    )
    reviewed_disclosure_version: str | None = Field(default=None, max_length=64)


class LlmConsentRequest(_ProviderConsentRequest):
    """Explicit, re-authenticated review of third-party transcript translation terms."""


class LlmConsentResponse(BaseModel):
    enabled: bool
    # `enabled` records the user's historic choice. This separate field is
    # false when the configured third-party policy changed, so a UI never
    # implies that a stale choice still authorizes new plaintext egress.
    active_for_current_policy: bool = False
    # GDPR Art. 7 record (additive): when consent was given and against
    # which disclosure version. Both null while consent is off.
    llm_consent_at: datetime | None = None
    llm_consent_disclosure: str | None = None
    # Opaque SHA-256 fingerprint of the provider/endpoint/model/retention
    # terms accepted by the account. It lets clients detect that consent is
    # stale after an operator changes third-party processing.
    llm_consent_policy: str | None = None


class VoiceConsentRequest(_ProviderConsentRequest):
    """Explicit, re-authenticated review of third-party speech-to-text terms."""


class VoiceConsentResponse(BaseModel):
    enabled: bool
    # Same stale-choice honesty as LlmConsentResponse: false once the
    # configured STT policy changed under a recorded yes.
    active_for_current_policy: bool = False
    voice_consent_at: datetime | None = None
    voice_consent_disclosure: str | None = None
    voice_consent_policy: str | None = None


# Voice journaling request/response schemas. The audio_b64
# ceiling is a generous STATIC bound: the live route cap is the middleware's
# route-scoped settings.audio_max_body_bytes (4 MiB default); this field cap
# only bounds pydantic's own work before the route runs.
MAX_AUDIO_B64 = 6_000_000
MAX_AUDIO_MIME_CHARS = 64
# A transcript is journal-sized text (mirrors the analysis corpus bound);
# source_lang is a bare ISO 639-1 code when the client knows it.
MAX_TRANSLATION_TEXT_CHARS = 100_000
LANGUAGE_CODE_PATTERN = r"^[a-z]{2}(-[A-Za-z0-9]{2,8})?$"


class AudioTranscriptionRequest(StrictRequestModel):
    audio_b64: str = Field(min_length=1, max_length=MAX_AUDIO_B64)
    mime: str = Field(min_length=3, max_length=MAX_AUDIO_MIME_CHARS)
    # Client-declared recording length; the route tightens the bound to
    # settings.audio_max_duration_seconds.
    duration_seconds: int = Field(ge=1, le=86_400)


class AudioTranscriptionResponse(BaseModel):
    original_text: str
    # ISO 639-1 when the provider's detected language was recognized.
    language: str | None = None
    # The provider's own language string, preserved for debugging/diagrams.
    language_raw: str = ""
    # Null when translation was unavailable (LLM unconfigured / failed) —
    # degraded mode, not an error: the original transcript stands alone.
    english_text: str | None = None
    provider_name: str = ""
    policy_version: str = ""


class AudioTranslationRequest(StrictRequestModel):
    """Re-translate an EDITED transcript before saving (payload v3 keeps
    english_text in sync with the saved text)."""

    text: str = Field(min_length=1, max_length=MAX_TRANSLATION_TEXT_CHARS)
    source_lang: str | None = Field(default=None, pattern=LANGUAGE_CODE_PATTERN)


class AudioTranslationResponse(BaseModel):
    english_text: str | None = None


class AudioAttachmentCreate(StrictRequestModel):
    """Upload (or replace) the kept recording for one entry. The blob is
    the patient-side AES-GCM envelope (nonce||ct||tag, base64) under the
    audio AAD — opaque to the server."""

    client_entry_id: str = Field(pattern=CLIENT_ID_PATTERN)
    blob: str = Field(min_length=1, max_length=MAX_AUDIO_B64)
    mime: str = Field(min_length=3, max_length=MAX_AUDIO_MIME_CHARS)
    duration_seconds: int = Field(ge=1, le=86_400)


class AudioAttachmentOut(BaseModel):
    """Full attachment fetch (owner or consented therapist): the encrypted
    blob plus the metadata needed to label and play it client-side."""

    id: str
    client_entry_id: str
    blob: str
    mime_type: str
    duration_seconds: int
    size_bytes: int
    created_at: datetime
    expires_at: datetime


class AudioAttachmentCreated(BaseModel):
    attachment_id: str
    expires_at: datetime
    size_bytes: int


class MetaResponse(BaseModel):
    """Unauthenticated, non-personal server facts the client needs to render
    honest UI (threshold progress, whether the LLM path even exists)."""

    version: str
    api_version: str  # "v1" — the canonical mount is /api/v1 (/api is legacy)
    unlock_days: int
    llm_available: bool
    llm_provider_name: str | None = None
    llm_data_retention: str | None = None
    llm_disclosure_version: str | None = None
    llm_policy_fingerprint: str | None = None
    sharing_available: bool = False
    sharing_disclosure_version: str | None = None
    sharing_access_log_retention_days: int | None = None
    # Advertise transcription details only when the feature and provider are both
    # configured.
    audio_available: bool = False
    stt_provider_name: str | None = None
    stt_data_retention: str | None = None
    stt_disclosure_version: str | None = None
    stt_policy_fingerprint: str | None = None


class InsightsResponse(BaseModel):
    phase: str
    active_days: int
    streak: int
    days_remaining: int
    blob: str | None = None
    # Analysis generation of the stored patterns blob (0 when none): must
    # equal the ``state_seq`` inside the decrypted payload and must never
    # decrease across a client's sessions (rollback-replay detection).
    state_seq: int = 0


class QuestionResponse(BaseModel):
    for_date: date
    blob: str


class InsightOut(BaseModel):
    kind: str
    for_date: date | None
    blob: str
    created_at: datetime
    # Include the generation so the importing client can verify it against the encrypted
    # payload.
    state_seq: int = 0


class AudioExportRow(BaseModel):
    """An encrypted recording and its metadata in an account export."""

    id: str
    client_entry_id: str
    mime_type: str
    duration_seconds: int
    size_bytes: int
    content_version: int = 1
    created_at: datetime | None = None
    expires_at: datetime
    blob: str  # base64 of the stored ciphertext object


class ConsentEventOut(BaseModel):
    id: str
    kind: str
    action: str
    disclosure: str | None = None
    policy: str | None = None
    consent_id: str | None = None
    share_voice: bool | None = None
    event_version: int = 1
    occurred_at: datetime


class AccessLogExportRow(BaseModel):
    id: str
    actor_id: str
    actor_role: str
    action: str
    at: datetime
    chain_seq: int


class ExportBundle(BaseModel):
    version: int
    exported_at: datetime
    # Canonical account name is required to open the v2 key-envelope AAD.
    username: str | None = None
    user_id: str
    salt: str
    age_attestation_version: str | None = None
    age_attested_at: datetime | None = None
    recovery_enabled: bool = False
    recovery_set_at: datetime | None = None
    recovery_scheme: Literal["v1", "v2"] | None = None
    llm_consent: bool
    # Same Art. 7 record as the consent endpoint (additive; null when off).
    llm_consent_at: datetime | None = None
    llm_consent_disclosure: str | None = None
    llm_consent_policy: str | None = None
    voice_consent: bool = False
    voice_consent_at: datetime | None = None
    voice_consent_disclosure: str | None = None
    voice_consent_policy: str | None = None
    # Sharing records (metadata only — no wrapped keys; they are useless
    # without the therapist's private key anyway). Additive: old bundles
    # predate sharing and decrypt unchanged.
    shares: list[ShareRecord] = []
    consent_events: list[ConsentEventOut] = []
    access_log: list[AccessLogExportRow] = []
    entries: list[EntryOut]
    insights: list[InsightOut]
    audio: list[AudioExportRow] = []
    measures: list[MeasureOut] = []
    # Restoring a v2 account requires its client KDF parameters and wrapped data key.
    key_scheme: str = "v1"
    wrapped_data_key: str | None = None
    kdf_params: dict[str, int | str] | None = None


def entry_out(row: Entry, audio: "AudioAttachmentMeta | None" = None) -> EntryOut:
    """Render an entry with a content version of at least one and any unexpired
    recording metadata supplied by the caller.
    """
    return EntryOut(
        id=row.id,
        client_entry_id=row.client_entry_id,
        blob=base64.b64encode(bytes(row.blob)).decode("ascii"),
        entry_date=row.entry_date,
        received_at=row.received_at,
        content_version=row.content_version if row.content_version is not None else 1,
        audio=audio,
    )


MAX_SPKI_B64 = 128
MAX_WRAP_B64 = 512
MAX_THERAPIST_KEY_BLOB_B64 = 1024
# Reject controls and bidirectional formatting that can disguise a name on consent screens.
DISPLAY_NAME_FORBIDDEN = (
    "\x00-\x1f"  # Cc controls — includes \n and \t (single-line field)
    "\x7f-\x9f"  # Cc controls (DEL + C1 range)
    "\u00ad"  # soft hyphen (Cf)
    "\u200b-\u200f"  # ZWSP, ZWNJ, LRM, RLM (Cf)
    "\u2028\u2029"  # Zl/Zp line/paragraph separators
    "\u202a-\u202e"  # bidi embedding/override controls (Cf)
    "\u2060-\u206f"  # word joiner … invisible operators + bidi isolates (Cf)
    "\ufeff"  # zero-width no-break space / BOM (Cf)
    "\ufff9-\ufffb"  # interlinear annotation controls (Cf)
)
DISPLAY_NAME_PATTERN = "^[^" + DISPLAY_NAME_FORBIDDEN + "]{1,120}$"


class TherapistRegisterRequest(StrictRequestModel):
    username: str = Field(pattern=USERNAME_PATTERN)
    salt: str = Field(min_length=1, max_length=MAX_SALT_B64)
    verifier: str = Field(min_length=1, max_length=MAX_VERIFIER_B64)
    age_attestation: Literal["minimum_age_confirmed_v1"]
    display_name: str = Field(pattern=DISPLAY_NAME_PATTERN)
    wrap_pub_key: str = Field(min_length=1, max_length=MAX_SPKI_B64)
    # b64 AES-GCM(PKCS8 DER private key) under the therapist's
    # password-derived KEK; opaque to the server, size-capped only.
    wrap_key_blob: str = Field(min_length=1, max_length=MAX_THERAPIST_KEY_BLOB_B64)


class TherapistMeResponse(BaseModel):
    user_id: str = ""
    username: str
    display_name: str
    wrap_pub_key: str
    wrap_key_blob: str
    totp_enabled: bool = False
    notes_keyring_blob: str | None = None
    custody_version: int = 0


class TherapistCustodyRequest(StrictRequestModel):
    verifier: str = Field(min_length=1, max_length=MAX_VERIFIER_B64)
    operation_id: str = Field(
        pattern=r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
    )
    expected_custody_version: int = Field(ge=0, le=2**63 - 2)
    custody_version: int = Field(ge=1, le=2**63 - 1)
    notes_keyring_blob: str = Field(min_length=1, max_length=87384)


class TherapistPasswordRequest(TherapistCustodyRequest):
    new_salt: str = Field(min_length=1, max_length=MAX_SALT_B64)
    new_verifier: str = Field(min_length=1, max_length=MAX_VERIFIER_B64)
    wrap_pub_key: str = Field(min_length=1, max_length=MAX_SPKI_B64)
    wrap_key_blob: str = Field(min_length=1, max_length=MAX_THERAPIST_KEY_BLOB_B64)


class WrapKeyRotateRequest(StrictRequestModel):
    """The therapist's replacement public sharing key and encrypted private wrap."""

    wrap_pub_key: str = Field(min_length=1, max_length=MAX_SPKI_B64)
    wrap_key_blob: str = Field(min_length=1, max_length=MAX_THERAPIST_KEY_BLOB_B64)
    expected_custody_version: int | None = Field(default=None, ge=0, le=2**63 - 1)


class PatientAccessLogOut(BaseModel):
    """One patient access-log row. The actor identifies a patient action or a therapist
    action and includes the available actor display name.
    """

    at: datetime
    action: str
    actor: str
    actor_name: str | None = None


class TherapistAccessLogOut(BaseModel):
    """The therapist's own action history (accountability view): every
    read/write the portal performed, newest first. `patient_name` is the
    acted-on patient's display name (None for self-lifecycle rows such
    as wrap_key_rotate)."""

    at: datetime
    action: str
    patient_name: str | None = None


class PairingCodeResponse(BaseModel):
    code: str
    expires_in: int


class PairingLookupRequest(StrictRequestModel):
    # Free-form on purpose: a validation error would leak nothing here, but
    # the code alphabet is normalized in one place (security.sharing) and a
    # wrong code must simply 404.
    code: str = Field(min_length=1, max_length=32)


class PairingLookupResponse(BaseModel):
    therapist_id: str
    display_name: str
    wrap_pub_key: str
    # Clients compare the six-digit verification string and wrap-key fingerprint before
    # confirming a grant.
    sas: str = ""
    wrap_key_fingerprint: str = ""


class TherapistPairingSasResponse(BaseModel):
    """The therapist-side half of the out-of-band pairing comparison.

    Same SAS construction as the patient's pairing/lookup response, over
    the therapist's CURRENT live pairing session and the named patient;
    the portal displays it next to the wrap-key fingerprint."""

    sas: str
    wrap_key_fingerprint: str
    # How much longer the underlying pairing code lives (seconds) — lets
    # the portal warn "request a fresh code" instead of comparing a SAS
    # that is about to expire.
    expires_in: int


class ConsentGrantRequest(StrictRequestModel):
    code: str = Field(min_length=1, max_length=32)
    ephemeral_pub: str = Field(min_length=1, max_length=MAX_SPKI_B64)
    wrapped_key: str = Field(min_length=1, max_length=MAX_WRAP_B64)
    # Which disclosure copy the patient answered (GDPR Art. 7 parity with
    # the LLM consent record). The client sends the version it displayed.
    disclosure: str = Field(min_length=1, max_length=64)


class ConsentOut(BaseModel):
    """The patient's view of their grants."""

    id: str
    therapist_id: str
    display_name: str
    username: str
    status: str
    disclosure: str | None = None
    granted_at: datetime
    revoked_at: datetime | None = None
    # A patient can use the therapist public key to rewrap a rotated data key without
    # pairing again.
    therapist_wrap_pub_key: str | None = None
    share_voice: bool = False


class ConsentRewrapRequest(StrictRequestModel):
    """Re-wrap the data key of an ACTIVE consent to the same therapist.

    Sent by the client after POST /processing/rekey rotated the account's
    data key: the old wrapped_key opened the PREVIOUS key and is now dead
    weight. Same shape/validation as the grant payload's key fields, and
    the same password re-auth (X-Account-Verifier): a stolen bearer must not
    be able to substitute key material inside a live share.
    """

    ephemeral_pub: str = Field(min_length=1, max_length=MAX_SPKI_B64)
    wrapped_key: str = Field(min_length=1, max_length=MAX_WRAP_B64)


class ShareVoiceRequest(StrictRequestModel):
    """The requested voice-sharing permission for a single active therapist grant."""

    enabled: bool


class PatientOut(BaseModel):
    """The therapist's patient list — one row per consent, revoked ones
    included (the therapist knew the patient; hiding them would only be
    confusing, and the wrapped key is already gone)."""

    user_id: str
    username: str
    status: str
    granted_at: datetime
    revoked_at: datetime | None = None
    # Absent while revoked — there is nothing left to unwrap.
    ephemeral_pub: str | None = None
    wrapped_key: str | None = None
    # The first eligible recompute after a grant creates the summary encrypted for the
    # therapist.
    summary_blob: str | None = None
    summary_eph_pub: str | None = None
    summary_updated_at: datetime | None = None
    # Revoked grants omit the voice permission. Active grants report its current value.
    share_voice: bool | None = None


class MeasureCreate(StrictRequestModel):
    """One recorded questionnaire completion: an opaque blob (the client
    encrypts the score payload under the data key, AAD ("measure", user,
    client_measure_id)) plus the client's calendar day of completion."""

    client_measure_id: str = Field(pattern=CLIENT_ID_PATTERN)
    blob: str = Field(min_length=1, max_length=8192)  # b64 envelope; scores are tiny
    measure_date: date


class MeasureOut(BaseModel):
    id: str
    client_measure_id: str
    blob: str
    measure_date: date
    received_at: datetime


class MeasureDeleteResponse(BaseModel):
    """The measures revision after deletion, also returned in X-Measures-Revision for
    paged sync.
    """

    measures_revision: int


class NoteCreateRequest(StrictRequestModel):
    client_note_id: str = Field(pattern=CLIENT_ID_PATTERN)
    # A null pattern ID means a general note. An empty string cannot name a pattern.
    pattern_pid: str | None = Field(default=None, min_length=1, max_length=200)
    blob: str = Field(min_length=1, max_length=MAX_BLOB_B64)

    custody_version: int | None = Field(default=None, ge=0, le=2**63 - 1)


class NoteRekeyRevisionItem(StrictRequestModel):
    """Replacement ciphertext for one historical note revision."""

    revision_id: str = Field(min_length=1, max_length=32)
    blob: str = Field(min_length=1, max_length=MAX_BLOB_B64)


class NoteRekeyItem(StrictRequestModel):
    """One note to re-seal (current blob + its revision history)."""

    note_id: str = Field(min_length=1, max_length=32)
    blob: str = Field(min_length=1, max_length=MAX_BLOB_B64)
    base_version: int = Field(ge=1, le=2**63 - 1)
    revision_blobs: list[NoteRekeyRevisionItem] = Field(default_factory=list, max_length=50)


class NoteRekeyRequest(StrictRequestModel):
    """Batch of legacy notes and revisions resealed under the therapist's independent
    identity key. The operation preserves source bytes and advances note and
    collection versions without creating edit revisions.
    """

    expected_wrap_pub_key: str | None = Field(default=None, min_length=1, max_length=MAX_SPKI_B64)
    items: list[NoteRekeyItem] = Field(min_length=1, max_length=50)

    custody_version: int | None = Field(default=None, ge=0, le=2**63 - 1)


class NoteUpdateRequest(StrictRequestModel):
    """Replace a note based on the version displayed to the clinician. An absent
    base_version returns 400 version_required. A stale version returns 409
    version_conflict.
    """

    blob: str = Field(min_length=1, max_length=MAX_BLOB_B64)
    base_version: int | None = Field(default=None, ge=1, le=2**63 - 1)

    custody_version: int | None = Field(default=None, ge=0, le=2**63 - 1)


class NoteOut(BaseModel):
    id: str
    client_note_id: str
    pattern_pid: str | None
    blob: str
    created_at: datetime
    updated_at: datetime
    # Send this version as base_version when editing the note.
    version: int = 1


class LocalRecomputeRequest(StrictRequestModel):
    """Encrypted brain state and patterns produced on-device, together with the claimed
    analysis dates and base state sequence. The server uses stored entry dates for
    unlock eligibility.
    """

    base_state_seq: int  # the seq of the brain state the client built on
    state_blob: str = Field(min_length=1, max_length=MAX_STATE_BLOB_B64)
    patterns_blob: str = Field(min_length=1, max_length=MAX_STATE_BLOB_B64)
    analysis_dates: list[Annotated[str, Field(pattern=r"^\d{4}-\d{2}-\d{2}$")]] = Field(
        min_length=1, max_length=366
    )
    # The server cannot count patterns in an opaque client-encrypted payload.
    patterns_count: int | None = Field(default=None, ge=0, le=10_000)


class NoteRevisionOut(BaseModel):
    """A note's superseded ciphertext and replacement time. The stable client note ID
    supplies the same authenticated data as the live note.
    """

    representation: Literal["original", "migrated"] = "original"
    id: str
    blob: str
    created_at: datetime


class ShareRecord(BaseModel):
    """A sharing consent, as it travels in the account export: metadata
    only (who, when, status) — the wrapped key is the therapist's to
    unwrap, not the patient's document."""

    id: str
    therapist_id: str
    therapist_username: str
    therapist_display_name: str
    status: str
    granted_at: datetime
    revoked_at: datetime | None = None
    scope: str
    disclosure: str | None = None
    share_voice: bool = False
