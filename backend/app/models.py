"""Database models — the server stores ciphertext blobs and almost nothing else."""

from __future__ import annotations

import uuid
from datetime import date, datetime, timezone

from sqlalchemy import (
    BigInteger,
    Boolean,
    Date,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    LargeBinary,
    SmallInteger,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column
from sqlalchemy.types import TypeDecorator


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def new_id() -> str:
    # Deliberate deferral (documented so it is a choice, not an oversight):
    # primary keys are opaque random hex with NO CHECK constraints enforcing
    # length/format at the DB layer. Random ids need no shape policing at
    # this scale; the meaningful bounds (id lengths, enum-ish strings like
    # Insight.kind, date ranges) are enforced at the schema/config layers.
    return uuid.uuid4().hex


class UTCDateTime(TypeDecorator):
    """DateTime(timezone=True) that always reads back tz-aware UTC.

    SQLite has no tz-aware storage: aiosqlite returns NAIVE datetimes for a
    DateTime(timezone=True) column while asyncpg returns tz-aware ones, so
    API responses (entry received_at, insight created_at) would serialize
    differently per backend. Normalize aware binds to UTC *before* SQLite
    drops their offset: otherwise ``12:00+05:30`` comes back as ``12:00Z``
    (a different instant). Naive legacy values retain the historical
    interpretation as UTC, and every result is returned as aware UTC.
    """

    impl = DateTime(timezone=True)
    cache_ok = True

    def process_bind_param(self, value: datetime | None, dialect) -> datetime | None:
        if value is None:
            return None
        if value.tzinfo is None:
            # Existing application writes have always been utcnow(). Treat a
            # manually supplied naive value the same way rather than changing
            # its meaning only on one database dialect.
            return value.replace(tzinfo=timezone.utc)
        return value.astimezone(timezone.utc)

    def process_result_value(self, value: datetime | None, dialect) -> datetime | None:
        if value is None:
            return None
        if value.tzinfo is None:
            return value.replace(tzinfo=timezone.utc)
        return value.astimezone(timezone.utc)


class Base(DeclarativeBase):
    pass


ROLE_USER = "user"
ROLE_THERAPIST = "therapist"

# Canonical key-scheme and insight-kind literals (2026-09-28 deep audit,
# models LOW): these strings were retyped by hand at every use site — a
# typo compiles and fails only at runtime against DB rows or AAD
# derivation (the insight kinds feed crypto.build_aad). Import these
# instead of retyping.
KEY_SCHEME_V1 = "v1"
KEY_SCHEME_V2 = "v2"
KIND_PATTERNS = "patterns"
KIND_BRAIN = "brain"
KIND_QUESTION = "question"


class User(Base):
    __tablename__ = "users"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    username: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    # b64 of the client KDF salt (public-ish material, needed to log in)
    salt: Mapped[str] = mapped_column(String(128))
    # scrypt(auth_key, scrypt_salt) — the server never sees the auth key itself
    verifier: Mapped[bytes] = mapped_column(LargeBinary)
    scrypt_salt: Mapped[bytes] = mapped_column(LargeBinary)
    # NULL designates credentials that predate stored work factors.
    scrypt_verifier_n: Mapped[int | None] = mapped_column(Integer, nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)
    is_active: Mapped[bool] = mapped_column(default=True)
    # Server-recorded, versioned proof that registration included the
    # minimum-age affirmation.  Deliberately stores no date of birth: the
    # service needs evidence of the gate, not another identifying datum.
    age_attestation_version: Mapped[str | None] = mapped_column(String(32), nullable=True)
    age_attested_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    # Therapist sharing (2026-09-16): one account namespace, two roles. The
    # role gates which router an authenticated token may reach — journal
    # endpoints require "user", sharing endpoints require "therapist".
    # server_default matches migration c41f8a92d5e7 (2026-09-20 audit fix
    # L-33): the migration has always supplied one, so a fresh
    # create_all schema and an upgraded schema now define the same column.
    role: Mapped[str] = mapped_column(String(16), default=ROLE_USER, server_default=text("'user'"))
    # Therapist-only: shown to patients in the pairing flow (their consent
    # screen must name a human, not a username handle).
    display_name: Mapped[str | None] = mapped_column(String(120), nullable=True)
    # Therapist-only: b64 SPKI DER of a P-256 public key. Patients wrap their
    # data key to it (ECDH + HKDF + AES-GCM); the private half never leaves
    # the therapist's device unencrypted.
    wrap_pub_key: Mapped[str | None] = mapped_column(String(256), nullable=True)
    # Therapist-only: the P-256 PRIVATE key, PKCS8 DER, AES-256-GCM-encrypted
    # under an HKDF subkey of the therapist's password-derived master key.
    # The server stores the blob and cannot open it.
    wrap_key_blob: Mapped[bytes | None] = mapped_column(LargeBinary, nullable=True)
    # Client-encrypted notes key custody survives password/sharing rotations.
    notes_keyring_blob: Mapped[bytes | None] = mapped_column(LargeBinary, nullable=True)
    custody_version: Mapped[int] = mapped_column(BigInteger, default=0, server_default=text("0"))
    custody_operation_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    custody_operation_digest: Mapped[str | None] = mapped_column(String(64), nullable=True)
    custody_operation_epoch: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Exact response-loss recovery for an atomic corpus + credential rotation.
    rekey_operation_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    rekey_operation_digest: Mapped[str | None] = mapped_column(String(64), nullable=True)
    rekey_operation_epoch: Mapped[int | None] = mapped_column(Integer, nullable=True)
    rekey_operation_result: Mapped[str | None] = mapped_column(Text, nullable=True)
    # Bumped on logout: stateless HMAC tokens embed the epoch they were issued
    # under, so one integer per account is a full revocation list.
    token_epoch: Mapped[int] = mapped_column(default=1)
    # Cross-worker, database-backed proof that this subject has ever owned an
    # audit chain.  A missing AuditChainState may be treated as a fresh chain
    # only while this bit is false; no request-path journal scan is needed.
    # Optimistic snapshot markers for offset-paginated opaque collections.
    # Every successful entry mutation atomically advances entries_revision;
    # a therapist's successful note mutation atomically advances
    # notes_revision; every successful measure create and the corpus-wide
    # rekey advance measures_revision (2026-09-21 audit A-3).  They
    # deliberately live on the owning account rather
    # than on each row so a continuation can cheaply prove its collection did
    # not move between requests.  BigInteger keeps the canonical wire token
    # safely within a signed 64-bit decimal on both supported databases.
    entries_revision: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=0, server_default=text("0")
    )
    notes_revision: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=0, server_default=text("0")
    )
    measures_revision: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=0, server_default=text("0")
    )
    # Stable snapshots for retained sharing relationships.  Patient-facing
    # consent history and therapist-facing lifetime patient history advance
    # independently because rewraps/summaries can change only the latter.
    consents_revision: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=0, server_default=text("0")
    )
    patients_revision: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=0, server_default=text("0")
    )
    # Per-user explicit opt-in before any journal text is sent to the
    # third-party LLM endpoint (MINDPATTERN_LLM_URL). Off by default.
    llm_consent: Mapped[bool] = mapped_column(default=False)
    # GDPR Art. 7 demonstrability: a bare bool cannot show WHEN consent was
    # given or WHICH disclosure text it answered. Recorded by
    # PUT /account/llm-consent on enable (utcnow + LLM_DISCLOSURE_VERSION),
    # both cleared on withdrawal — NULL means "no consent record".
    llm_consent_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    llm_consent_disclosure: Mapped[str | None] = mapped_column(String(64), nullable=True)
    # Fingerprint of the exact third-party processing policy (endpoint,
    # provider, model, retention declaration and policy version) the user
    # accepted. A runtime provider/policy change makes old consent inert
    # until the user explicitly re-consents.
    llm_consent_policy: Mapped[str | None] = mapped_column(String(64), nullable=True)
    # Voice journaling (2026-09-29, docs/plans/voice-plan.md): per-user opt-in before
    # any recorded audio is sent to the third-party STT endpoint. Same
    # Art. 7 demonstrability + policy-fingerprint discipline as llm_consent
    # (services/stt.py judges currency); off by default. server_default
    # mirrors migration c3e7f1a9d2b4 (the L-33 parity rule).
    voice_consent: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=text("false")
    )
    voice_consent_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    voice_consent_disclosure: Mapped[str | None] = mapped_column(String(64), nullable=True)
    voice_consent_policy: Mapped[str | None] = mapped_column(String(64), nullable=True)
    # Optional therapist second factor (2026-09-21 audit C-2/F-4, delivered
    # 2026-09-22). totp_secret is AES-256-GCM-wrapped under an HKDF subkey
    # of the server token_secret (never plaintext at rest — a dumped
    # database must not hand over the second factor). totp_enabled is
    # deliberately NULLABLE with no server_default: NULL/absent means "not
    # enrolled", so the migration is a plain nullable add on every engine
    # and the schema-parity gate stays trivially true. totp_last_counter
    # pins the newest timestep already consumed (replay fence: a code is a
    # bearer proof, valid once inside its drift window).
    totp_secret: Mapped[str | None] = mapped_column(String(256), nullable=True)
    totp_enabled: Mapped[bool | None] = mapped_column(Boolean, nullable=True)
    totp_last_counter: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # --- v2 key scheme (2026-09-26 crypto-architecture remediation) ----------
    #
    # key_scheme: "v1" = the data key is HKDF-derived directly from the
    # password (every pre-2026-09-26 account; unchanged behavior, still the
    # default for legacy clients). "v2" = the data key is a RANDOM 32-byte
    # key the client wraps under a password-derived KEK
    # (security/envelope.py); the server stores the wrapped blob OPAQUELY —
    # the KEK input never leaves the client, so nothing here is decryptable
    # by the server. A v2 account changes its password in O(1): the client
    # unwraps locally, re-wraps under the new salt/kdf_params, and the
    # corpus (still encrypted under the SAME random data key) is untouched.
    key_scheme: Mapped[str] = mapped_column(
        String(8), nullable=False, default="v1", server_default=text("'v1'")
    )
    # b64 AES-256-GCM envelope of the random data key, exactly as uploaded
    # (nonce||ct||tag, 60 bytes decoded). NULL on v1 accounts; NULL on a v2
    # account is a hard data-loss state the endpoints refuse to create.
    wrapped_data_key: Mapped[bytes | None] = mapped_column(LargeBinary, nullable=True)
    # Key-recovery envelope (wave 3, 2026-09-30, opt-in): a random
    # user-held 32-byte recovery key. The server stores its SCRYPT VERIFIER
    # (never the key) and a CLIENT-SEALED copy of the data key that only
    # the recovery key opens — a forgotten password no longer destroys the
    # journal for accounts that created a kit. All nullable = feature off.
    recovery_salt: Mapped[bytes | None] = mapped_column(LargeBinary, nullable=True)
    recovery_verifier: Mapped[bytes | None] = mapped_column(LargeBinary, nullable=True)
    recovery_verifier_n: Mapped[int | None] = mapped_column(Integer, nullable=True)
    recovery_wrapped_data_key: Mapped[bytes | None] = mapped_column(LargeBinary, nullable=True)
    recovery_set_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    # 2026-10-01 audit C1: which verifier/seal scheme the kit uses.
    # 1 (and NULL, pre-column rows) = the raw recovery key doubles as the
    # server verifier AND the seal KEK input ("mindpattern/recovery/v1" —
    # a server that observed the key could open the sealed data key).
    # 2 = domain-separated: the server sees ONLY
    # HKDF(key, "mindpattern/recovery-verifier/v2") (scrypt-hashed, unable
    # to open anything); the data key is sealed under the never-sent
    # HKDF(key, "mindpattern/recovery-seal/v2").
    recovery_scheme: Mapped[int | None] = mapped_column(SmallInteger, nullable=True)
    # Maintained quota counters (wave 4, 2026-09-30): every entry/measure
    # write used to run an O(corpus) COUNT+SUM scan; these are updated in
    # the SAME transaction as the write and read by the quota checks.
    entry_count: Mapped[int] = mapped_column(Integer, default=0, server_default=text("0"))
    entry_blob_bytes: Mapped[int] = mapped_column(BigInteger, default=0, server_default=text("0"))
    measure_count: Mapped[int] = mapped_column(Integer, default=0, server_default=text("0"))
    # Canonical JSON of the client's kdf_params blob (see security.kdf) —
    # which KDF produced the keys, at what cost. Echoed back to
    # authenticated clients (GET /auth/key-envelope) and embedded in the
    # client's envelope AAD. NULL for v1 accounts (the v1 contract's
    # implicit pbkdf2-sha256-600k).
    kdf_params: Mapped[str | None] = mapped_column(String(256), nullable=True)


class AccountDeletionTombstone(Base):
    """Short-lived proof that a formerly valid token subject was erased.

    The row has no foreign key by design: it must survive deletion of the
    account it describes.  Its MAC is verified before the authentication
    layer returns the otherwise exceptional ``account_deleted`` response.
    """

    __tablename__ = "account_deletion_tombstones"
    __table_args__ = (Index("ix_account_deletion_tombstones_expiry", "expires_at"),)

    user_id: Mapped[str] = mapped_column(String(32), primary_key=True)
    role: Mapped[str] = mapped_column(String(16), nullable=False)
    token_epoch: Mapped[int] = mapped_column(BigInteger, nullable=False)
    auth_secret_version: Mapped[int] = mapped_column(Integer, nullable=False)
    deleted_at: Mapped[datetime] = mapped_column(UTCDateTime, nullable=False)
    expires_at: Mapped[datetime] = mapped_column(UTCDateTime, nullable=False)
    record_version: Mapped[int] = mapped_column(
        Integer, nullable=False, default=1, server_default=text("1")
    )
    record_mac: Mapped[str] = mapped_column(String(64), nullable=False)


class AccountDeletionJob(Base):
    """Durable bounded physical purge after immediate logical erasure."""

    __tablename__ = "account_deletion_jobs"
    __table_args__ = (
        Index("ix_account_deletion_jobs_requested", "requested_at"),
        Index("ix_account_deletion_jobs_phase", "phase"),
        Index("ix_account_deletion_jobs_updated", "updated_at", "user_id"),
    )

    user_id: Mapped[str] = mapped_column(String(32), primary_key=True)
    role: Mapped[str] = mapped_column(String(16), nullable=False)
    phase: Mapped[str] = mapped_column(
        String(32),
        nullable=False,
        default="note_revisions",
        server_default=text("'note_revisions'"),
    )
    attempts: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default=text("0")
    )
    requested_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)


class TotpBackupCode(Base):
    """One single-use TOTP recovery code (2026-09-26 pentest S-3/L-4).

    A lost authenticator previously required an operator to clear the
    ``users.totp_*`` columns — an out-of-band, social-engineerable path.
    Enrollment (POST /account/totp/enable) now mints a fresh set of
    single-use codes, stores only their HMAC-SHA256 digests (same standing
    as pairing-code digests: a database leak yields no live codes), and
    returns the plaintext exactly once. Login accepts a code from this set
    in place of the six-digit authenticator code; redemption is an atomic
    conditional UPDATE on ``used_at`` so concurrent presentations of the
    same code resolve to exactly one success. Rows die with the account
    (FK cascade) and are purged on TOTP disable; the operator clear path
    must clear this table too (see totp.py module docs).
    """

    __tablename__ = "totp_backup_codes"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    digest: Mapped[str] = mapped_column(String(64))
    used_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)


class Entry(Base):
    __tablename__ = "entries"
    __table_args__ = (
        UniqueConstraint("user_id", "client_entry_id", name="uq_user_client_entry"),
        Index("ix_entries_user_date", "user_id", "entry_date"),
        # Account export keysets on immutable receipt time rather than the
        # editable entry_date.  This index keeps that stable traversal from
        # re-sorting a whole account on every short-lived export page.
        Index("ix_entries_user_received_id", "user_id", "received_at", "id"),
    )

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    client_entry_id: Mapped[str] = mapped_column(String(64))
    blob: Mapped[bytes] = mapped_column(LargeBinary)  # opaque: nonce||ct||tag
    entry_date: Mapped[date] = mapped_column(Date)  # calendar day of the entry
    received_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)
    # Monotonic per-row content generation (2026-09-20 audit fix M-2): 1 on
    # create, +1 on every replaced blob. Clients bind it into the v2 entry
    # AAD so a compromised server cannot pair a stale-but-valid ciphertext
    # with a truthful version echo, and keep a per-id high-water mark.
    content_version: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=1, server_default=text("1")
    )
    # Authenticated server-side AAD history. Null seals are migration-only
    # records and fail closed online; an explicit trusted bootstrap seals
    # historical rows. Unknown (0) permits genuine legacy data until a v2
    # binding is positively authenticated, after which the bit is sticky.
    aad_guard_version: Mapped[int] = mapped_column(
        SmallInteger, nullable=False, default=0, server_default=text("0")
    )
    aad_guard_key_version: Mapped[int | None] = mapped_column(Integer, nullable=True)
    aad_guard_mac: Mapped[str | None] = mapped_column(String(64), nullable=True)


class EntryGuardBootstrap(Base):
    """One-time, operator-controlled adoption of existing entry metadata."""

    __tablename__ = "entry_guard_bootstrap"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    completed_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)


class Insight(Base):
    __tablename__ = "insights"
    __table_args__ = (
        Index("ix_insights_user_kind_date", "user_id", "kind", "for_date"),
        # Write idempotency key: the API upserts dated rows (questions) on
        # this constraint. NULL for_date rows (patterns/brain state) never
        # conflict under it — SQL NULLs are distinct — those stay
        # delete-then-insert under the per-user recompute lock.
        UniqueConstraint("user_id", "kind", "for_date", name="uq_insights_user_kind_date"),
        # SQL NULLs are distinct under the constraint above. Patterns and
        # brain state intentionally use NULL ``for_date``, so a partial
        # unique index is the database-level backstop that ensures one
        # current undated row per (user, kind), even outside the in-process
        # recompute lock (maintenance scripts, future topology changes, ...).
        Index(
            "uq_insights_user_kind_undated",
            "user_id",
            "kind",
            unique=True,
            sqlite_where=text("for_date IS NULL"),
            postgresql_where=text("for_date IS NULL"),
        ),
    )

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    kind: Mapped[str] = mapped_column(String(32))  # "patterns" | "brain" | "question"
    for_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    blob: Mapped[bytes] = mapped_column(LargeBinary)  # encrypted pattern/question payload
    # Rollback visibility (2026-09-19): a per-account monotonic counter for
    # the analysis generation this row belongs to, echoed by the API next to
    # the ciphertext AND embedded inside the encrypted patterns payload.
    # AES-GCM authenticates WHO/WHAT context, not WHICH VERSION — without a
    # sequence number, a compromised server could replay an earlier valid
    # state blob and the client had no way to notice. The server cannot
    # defend against its own storage (it owns both copies), but it CAN make
    # every rollback client-detectable: the payload's embedded value must
    # equal the echoed one, and neither may ever move backwards.
    state_seq: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=0, server_default=text("0")
    )
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)


# --- therapist sharing (2026-09-16) -----------------------------------------
#
# Zero-knowledge sharing model: the server brokers WHO may read WHAT, but
# never holds anything that can decrypt it. A consent row carries the
# patient's data key wrapped to the therapist's public key (ECDH-derived
# KEK); the therapist's portal unwraps it locally after a password unlock.
# Revocation clears the wrapped key and every therapist read path checks the
# consent's status first — the server cannot "un-see" bytes a browser
# already downloaded, which the pairing disclosure states plainly.


class Consent(Base):
    __tablename__ = "consents"
    __table_args__ = (
        UniqueConstraint("user_id", "therapist_id", name="uq_consents_user_therapist"),
        Index("ix_consents_therapist_status", "therapist_id", "status"),
    )

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    therapist_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    # "active" | "revoked". A revoked row keeps the pair's history (and the
    # therapist's notes) but wrapped_key is NULL — nothing left to decrypt
    # with, and re-granting flips the same row back to active.
    # server_defaults mirror migration c41f8a92d5e7 (2026-09-20 audit fix
    # L-33) so fresh (create_all) and upgraded schemas define the same
    # columns; the ORM always supplies values explicitly anyway.
    status: Mapped[str] = mapped_column(
        String(16), default="active", server_default=text("'active'")
    )
    # v1 scope is "full" (patterns + all entries). The column exists so a
    # future per-pattern scope is a data change, not a schema change.
    scope: Mapped[str] = mapped_column(String(16), default="full", server_default=text("'full'"))
    granted_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)
    revoked_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    # b64 SPKI DER of the EPHEMERAL P-256 key the patient's client generated
    # for this grant. With the therapist's public key it pins the ECDH
    # inputs so both sides derive the same KEK deterministically.
    ephemeral_pub: Mapped[str | None] = mapped_column(String(256), nullable=True)
    # AES-256-GCM(data_key) under HKDF(ECDH secret), AAD-bound to
    # ("consent-wrap", user_id, therapist_id) so a blob cannot be relocated
    # between consents undetected. NULL while revoked.
    wrapped_key: Mapped[bytes | None] = mapped_column(LargeBinary, nullable=True)
    # Caseload summary (2026-09-19): at every patient recompute the server
    # (inside the processing session, where the surfaced patterns already
    # exist in memory) writes a small per-consent summary — pattern count,
    # sensitive-card presence, newest first-seen — wrapped to the
    # THERAPIST's public key with the same ECIES construction as the data
    # key wrap (context "caseload-summary"). The therapist portal then
    # triages its caseload with N small decrypts instead of N full insight
    # blobs, and a sensitive card is discoverable WITHOUT opening every
    # chart. NULL until the patient's first recompute after the grant; NULL
    # again while revoked. The summary is metadata for an already-authorized
    # reader — the server learns nothing new in the clear.
    summary_blob: Mapped[bytes | None] = mapped_column(LargeBinary, nullable=True)
    summary_eph_pub: Mapped[str | None] = mapped_column(String(256), nullable=True)
    summary_updated_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    # Which sharing-disclosure copy the patient answered (the LLM consent's
    # Art. 7 record, applied to sharing).
    disclosure: Mapped[str | None] = mapped_column(String(64), nullable=True)
    # Voice journaling (2026-09-29, docs/plans/voice-plan.md): patient-toggled grant
    # letting THIS therapist fetch kept voice recordings. Default false —
    # text insights flow under the existing scope, voice is a separate,
    # louder disclosure (tone is the most identifying PHI in the system).
    # Hard-enforced by the therapist audio route; every fetch is
    # audit-logged there.
    share_voice: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=text("false")
    )


class ConsentEvent(Base):
    """Append-only evidence of consent and withdrawal decisions.

    Mutable account/consent rows remain the fast authorization state.  This
    table preserves the exact disclosure and provider-policy fingerprint
    that the person accepted even after they withdraw that permission.
    """

    __tablename__ = "consent_events"
    __table_args__ = (Index("ix_consent_events_user_at", "user_id", "occurred_at"),)

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    kind: Mapped[str] = mapped_column(String(16))
    action: Mapped[str] = mapped_column(String(16))
    disclosure: Mapped[str | None] = mapped_column(String(64), nullable=True)
    policy: Mapped[str | None] = mapped_column(String(64), nullable=True)
    consent_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
    share_voice: Mapped[bool | None] = mapped_column(Boolean, nullable=True)
    event_version: Mapped[int] = mapped_column(
        Integer, nullable=False, default=1, server_default=text("1")
    )
    occurred_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)


class Measure(Base):
    """A patient-recorded wellbeing measure (2026-09-19, MBC module): one
    opaque AES-GCM blob per completed questionnaire — e.g. a PHQ-9 the
    patient filled in the app. Same opacity contract as entries: the
    server stores ciphertext it cannot read; the PATIENT's client encrypts
    under the data key with AAD ("measure", user_id, client_measure_id),
    and the therapist portal decrypts with the per-consent unwrapped data
    key. The app never interprets a score — interpretation belongs to the
    clinician the patient chose to share with."""

    __tablename__ = "measures"
    __table_args__ = (
        UniqueConstraint("user_id", "client_measure_id", name="uq_user_client_measure"),
        Index("ix_measures_user_date", "user_id", "measure_date"),
    )

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    client_measure_id: Mapped[str] = mapped_column(String(64))
    blob: Mapped[bytes] = mapped_column(LargeBinary)  # opaque: nonce||ct||tag
    measure_date: Mapped[date] = mapped_column(Date)  # calendar day completed
    received_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)


class PairingCode(Base):
    """A short-lived, single-use code a therapist displays and a patient
    types. The server stores only an HMAC of the code: a database leak must
    not turn unconsumed codes into grants."""

    __tablename__ = "pairing_codes"
    __table_args__ = (
        # The HMAC digest is the authoritative identity of a live pairing
        # code. Without this constraint, the creation path's IntegrityError
        # retry was dead code and a rare collision could resolve to another
        # therapist's latest row.
        UniqueConstraint("code_hash", name="uq_pairing_codes_code_hash"),
        Index("ix_pairing_codes_expires_at", "expires_at"),
        Index("ix_pairing_codes_therapist_id", "therapist_id"),
    )

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    therapist_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    code_hash: Mapped[str] = mapped_column(String(128))
    recipient_key: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)
    expires_at: Mapped[datetime] = mapped_column(UTCDateTime)
    # Set when a patient redeems the code in a successful grant; a code with
    # consumed_at set is dead regardless of expiry.
    consumed_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)


class TherapistNote(Base):
    """A clinician's note about a patient, optionally attached to one
    pattern id. The blob is AES-256-GCM under the therapist's own
    password-derived key: therapist-private by construction (the patient's
    app has no path to these rows at all), exactly like paper session notes.

    Notes key to (therapist, patient) rather than to a consent row, so
    revoking and re-granting access keeps the therapist's continuity."""

    __tablename__ = "therapist_notes"
    __table_args__ = (
        UniqueConstraint("therapist_id", "client_note_id", name="uq_notes_therapist_client"),
        # 2026-09-21 audit B-6: the (therapist_id, user_id) index was a
        # strict prefix of ix_notes_therapist_patient_created and served
        # zero queries — every notes read orders by created_at. Dropped;
        # only the covering index remains.
        Index(
            "ix_notes_therapist_patient_created",
            "therapist_id",
            "user_id",
            "created_at",
            "id",
        ),
        Index("ix_notes_user_id", "user_id"),
    )

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    therapist_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    # Client-generated id (the entries' client_entry_id pattern): the blob's
    # AAD binds to it, and it makes POST idempotent-retryable.
    client_note_id: Mapped[str] = mapped_column(String(64))
    migration_key_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    migration_source_blob: Mapped[bytes | None] = mapped_column(
        LargeBinary, nullable=True, deferred=True
    )
    # Pattern pid ("temporal:work", "mood_shift:", …) or NULL for a general
    # patient note. Pids survive recomputes; a semantic fork (~2) retires the
    # old pid and the note stays attached to the retired one.
    # Privacy posture (audit L-30, documented trade-off): this is the one
    # analysis-derived plaintext the server holds beyond the core clear-
    # metadata set — a pid reveals that a note concerns a coarse pattern
    # topic (never note text; text/timestamps live in the ciphertext blob).
    # Disclosed in README "Metadata the server does hold" and the DPIA.
    pattern_pid: Mapped[str | None] = mapped_column(String(200), nullable=True)
    blob: Mapped[bytes] = mapped_column(LargeBinary)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)
    # 2026-09-26 audit item 15: optimistic-concurrency version for clinical
    # notes. 1 on create, +1 on every changing PATCH. Clients echo the
    # version they based their edit on (base_version); a mismatch is a 409
    # version_conflict, never a silent last-write-wins overwrite. The
    # server_default keeps a fresh create_all schema and an upgraded schema
    # defining the same column (the L-33 parity rule).
    version: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=1, server_default=text("1")
    )


class AudioAttachment(Base):
    """One KEPT voice recording for an entry, stored as opaque client-side
    ciphertext (docs/plans/voice-plan.md, 2026-09-29).

    The patient's client encrypts the audio with the SAME data key as the
    entry, AAD-bound to ("audio", user_id, client_entry_id, 1); the server
    stores bytes it cannot read in object storage (S3, or the development
    local-dir store) and only this metadata. Retention is enforced by
    expiry: expires_at = created_at + MINDPATTERN_AUDIO_RETENTION_DAYS
    (default 30), swept periodically and checked lazily on every fetch —
    the transcript, not the recording, is the durable record. Rows die
    with the account (CASCADE) and with their entry (delete_entry cleans
    row + object); the therapist fetch path additionally requires the
    consent's share_voice flag and writes an audit row per access.
    """

    __tablename__ = "audio_attachments"
    __table_args__ = (
        UniqueConstraint("user_id", "client_entry_id", name="uq_audio_user_client_entry"),
        Index("ix_audio_user_expires", "user_id", "expires_at"),
    )

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    # The entry this recording belongs to (entries.client_entry_id — the
    # same client-generated id the audio AAD binds to).
    client_entry_id: Mapped[str] = mapped_column(String(64))
    # Which store holds the object: "s3" | "local".
    backend: Mapped[str] = mapped_column(String(8))
    # Server-generated storage key (uuid-based; client_entry_id is never
    # used in a path). Format: audio/{user_id}/{32-hex}.enc
    storage_key: Mapped[str] = mapped_column(String(256))
    storage_locator: Mapped[str | None] = mapped_column(String(2048), nullable=True)
    size_bytes: Mapped[int] = mapped_column(Integer)
    mime_type: Mapped[str] = mapped_column(String(64))
    # Client-declared recording length (advisory metadata, like the
    # transcription request's field; the size cap is the hard bound).
    duration_seconds: Mapped[int] = mapped_column(Integer)
    # Audio envelope version (the AAD's 4th element — independent of the
    # entry's content_version; bumped only if the audio format changes).
    content_version: Mapped[int] = mapped_column(
        Integer, nullable=False, default=1, server_default=text("1")
    )
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)
    expires_at: Mapped[datetime] = mapped_column(UTCDateTime)


class AudioDeletion(Base):
    """Durable object tombstones; intentionally independent of deleted accounts."""

    __tablename__ = "audio_deletions"
    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    # Survives the User row so an asynchronous account purge can prove all
    # provider objects are gone before retiring its deletion job.
    owner_id: Mapped[str | None] = mapped_column(String(32), nullable=True, index=True)
    backend: Mapped[str] = mapped_column(String(8))
    storage_key: Mapped[str] = mapped_column(String(256))
    storage_locator: Mapped[str | None] = mapped_column(String(2048), nullable=True)
    not_before: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow, index=True)
    attempts: Mapped[int] = mapped_column(Integer, default=0, server_default=text("0"))
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)


class AudioInventoryCursor(Base):
    """Durable, privacy-safe cursor for bounded object-store reconciliation.

    ``store_id`` is a SHA-256 digest of the backend plus locator, not the
    bucket name or local path itself.  Persisting the cursor prevents a large
    inventory's lexicographically early objects from starving later pages
    across sweep cycles and process restarts.
    """

    __tablename__ = "audio_inventory_cursor"

    store_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    after_key: Mapped[str | None] = mapped_column(String(256), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)


class TherapistNoteRevision(Base):
    """One superseded revision of a therapist note (Phase 3, 2026-09-21 —
    the clinic-readiness "note edit history"). Written when an update
    CHANGES the blob; the live row remains the current note. Ciphertext
    under the SAME note AAD (client_note_id is stable across revisions),
    therapist-private by construction like the note itself. Revisions die
    with their note (CASCADE) and with the therapist's account."""

    __tablename__ = "therapist_note_revisions"
    __table_args__ = (
        Index("ix_note_revisions_note_created", "note_id", "created_at"),
        Index("ix_note_revisions_therapist_id", "therapist_id"),
    )

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    note_id: Mapped[str] = mapped_column(ForeignKey("therapist_notes.id", ondelete="CASCADE"))
    therapist_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    blob: Mapped[bytes] = mapped_column(LargeBinary)
    migrated_blob: Mapped[bytes | None] = mapped_column(LargeBinary, nullable=True, deferred=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)


class AccessLog(Base):
    """Who touched whose shared data, when. Clinically expected metadata:
    the therapist-facing reads are auditable even though their CONTENT is
    invisible to the server. actor_id/user_id are plain strings, NOT FKs —
    the audit trail must outlive the account rows it describes (a patient
    deleting their account does not erase the fact that a therapist read
    their patterns last week).

    2026-09-26 audit item 16: forward hash chain for tamper evidence. The
    chain scope is ONE PATIENT (user_id): each new row's prev_hash is the
    entry_hash of that patient's previous row and entry_hash = SHA-256 over
    (prev_hash, actor_id, user_id, action, occurred_at, actor_role) in the
    current versioned canonical encoding — see app/api/_audit.py for the
    one implementation both writers and verification use. Scope rationale: the patient's access
    trail is the compliance artifact that must survive every other row's
    deletion (accounts cascade away; audit rows deliberately do not), and a
    per-patient chain keeps verification a single patient-scoped walk — an
    actor deleting THEIR account can never break a patient's chain, and a
    compromised database cannot rewrite one patient's history without
    recomputing every later hash in that same chain. chain_seq is the
    per-patient insertion order assigned by the append helper; a retention
    sweep may prune the OLDEST rows only after full verification and after
    advancing the HMAC-sealed retained-prefix anchor.

    New rows are appended exclusively through api._audit.append_access_log
    (every historical insert site routes through it);
    the columns below are otherwise write-once.
    """

    __tablename__ = "access_log"
    __table_args__ = (
        Index("ix_access_log_actor", "actor_id", "at"),
        Index("ix_access_log_user", "user_id", "at"),
        # Retention sweeps are time-leading DELETEs; actor/user-leading
        # indexes cannot efficiently find the oldest rows globally.
        Index("ix_access_log_at", "at"),
        # Chain traversal: one patient's rows in insertion order, UNIQUE per
        # patient — the database-side backstop that makes concurrent seq
        # assignment fail loudly instead of forking the chain (the in-process
        # per-patient lock in app/api/_audit.py is the primary serializer).
        # Declared as a unique INDEX, not a UniqueConstraint: the chain lands
        # via ALTER on existing databases, and SQLite cannot add constraints
        # post-hoc — a unique index enforces identically on both engines.
        Index("uq_access_log_user_chain_seq", "user_id", "chain_seq", unique=True),
    )

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    actor_id: Mapped[str] = mapped_column(String(32))
    # "user" | "therapist" — who performed the action.
    actor_role: Mapped[str] = mapped_column(String(16))
    user_id: Mapped[str] = mapped_column(String(32))  # the patient whose data it concerns
    # "grant" | "revoke" | "read_insights" | "read_entries" | "read_notes" |
    # "write_note" | "update_note" | "delete_note" | "read_measures" |
    # "delete_measure" | "list_patients" (one row per listed patient, audit
    # fix H-14) | self-lifecycle actions (wrap_key_rotate,
    # credential_rotated, account_deleted, totp_*, ...)
    action: Mapped[str] = mapped_column(String(32))
    at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)
    # Forward chain (item 16). prev_hash is the previous row's entry_hash
    # for the same patient (NULL on a genesis row). entry_hash is the row's
    # own seal. Pre-existing rows are backfilled deterministically by the
    # c6e0b4f8a2d9 migration (documented genesis backfill).
    chain_seq: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("1"))
    prev_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)
    entry_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)
    # Independent-audit 2026-09-27: keyed seal (HMAC-SHA256 over
    # user_id:chain_seq:entry_hash under a secret held OUTSIDE the
    # database). entry_hash alone is over public fields, so an attacker
    # with arbitrary DB write access could rewrite a whole trail and
    # recompute every link — the MAC makes that rewrite forgeable only
    # with the server's key. Rows written before the column existed keep
    # NULL (link-verified legacy; verification counts them honestly) —
    # they age out through retention like every pre-chain row.
    entry_mac: Mapped[str | None] = mapped_column(String(64), nullable=True)
    # Version of the out-of-database HMAC key that sealed this row.  Old
    # versions stay verifiable through the configured audit key ring while
    # new appends move to the current key without rewriting history.
    mac_key_version: Mapped[int] = mapped_column(
        Integer, nullable=False, default=1, server_default=text("1")
    )
    # v1 hashes the original five fields; v2 additionally authenticates
    # actor_role.  Keeping the version on-row lets upgraded deployments
    # verify historical v1 records without silently weakening new records.
    record_version: Mapped[int] = mapped_column(
        Integer, nullable=False, default=2, server_default=text("2")
    )


class AuditJournalPending(Base):
    """Committed chain positions awaiting a durable independent journal append."""

    __tablename__ = "audit_journal_pending"
    __table_args__ = (
        ForeignKeyConstraint(
            ["user_id", "chain_seq"],
            ["access_log.user_id", "access_log.chain_seq"],
            ondelete="RESTRICT",
        ),
    )

    user_id: Mapped[str] = mapped_column(String(32), primary_key=True)
    chain_seq: Mapped[int] = mapped_column(BigInteger, primary_key=True)


class AuditChainState(Base):
    """Durable, HMAC-sealed high-water mark for one patient's audit chain.

    This row is intentionally not a foreign key: account deletion and log
    retention must not reset the next sequence number or erase the retained
    prefix anchor.
    """

    __tablename__ = "audit_chain_state"

    user_id: Mapped[str] = mapped_column(String(32), primary_key=True)
    head_seq: Mapped[int] = mapped_column(BigInteger, nullable=False)
    head_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    head_at: Mapped[datetime] = mapped_column(UTCDateTime, nullable=False)
    first_retained_seq: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    first_retained_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)
    state_version: Mapped[int] = mapped_column(
        Integer, nullable=False, default=1, server_default=text("1")
    )
    mac_key_version: Mapped[int] = mapped_column(
        Integer, nullable=False, default=1, server_default=text("1")
    )
    state_mac: Mapped[str | None] = mapped_column(String(64), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)


class AuditSweepCursor(Base):
    """Independent durable cursors for audit verification and pruning."""

    __tablename__ = "audit_sweep_cursor"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    last_user_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
    prune_last_user_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
    # Start times survive process restarts and let monitoring distinguish a
    # healthy bounded catch-up from a traversal whose oldest work is stuck.
    verification_cycle_started_at: Mapped[datetime | None] = mapped_column(
        UTCDateTime, nullable=True
    )
    # Incremental full-chain verification checkpoint.  It is HMAC-sealed
    # outside the database (including last_user_id), so a database writer
    # cannot skip owners or splice a different page boundary into a walk.
    verification_owner_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
    verification_snapshot_head_seq: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    verification_snapshot_head_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)
    verification_next_seq: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    verification_previous_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)
    verification_rows_checked: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=0, server_default=text("0")
    )
    verification_mac_key_version: Mapped[int | None] = mapped_column(Integer, nullable=True)
    verification_checkpoint_mac: Mapped[str | None] = mapped_column(String(64), nullable=True)
    prune_cycle_started_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)


class TokenRevocation(Base):
    """Durable single-token logout record (independent audit 2026-09-27).

    The jti revocation used to live ONLY in the process-local store: a
    deploy or crash emptied it and every logged-out bearer resurrected
    until its own exp (up to 24h) — the exact token-theft scenario logout
    exists for. Logout now writes the jti here in the same lifecycle
    transaction, boot re-hydrates the in-memory cache from this table,
    and the daily sweep prunes rows whose tokens have expired. jti is a
    random 128-bit hex string (32 chars); no FK on purpose — a revocation
    must outlive any account row churn it describes.
    """

    __tablename__ = "token_revocation"
    __table_args__ = (
        # The daily prune is an expiry-leading DELETE; the boot hydration
        # reads unexpired rows newest-expiry-first.
        Index("ix_token_revocation_expiry", "expires_at"),
    )

    jti: Mapped[str] = mapped_column(String(64), primary_key=True)
    # The token's own exp: the revocation is dead the moment its token is.
    expires_at: Mapped[datetime] = mapped_column(UTCDateTime)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)


class RekeyJournal(Base):
    """Resumable progress record for POST /processing/rekey (2026-09-26
    audit item 11).

    The rekey used to hold ONE transaction across every batch's CPU work;
    it now commits each batch in a short transaction and journals the
    cursor here, atomically with the batch's blob rewrites. A rekey that
    dies mid-way (process crash, DB failure) leaves a partially rotated
    account plus this row. 2026-09-28 audit H-1: the retry RE-WALKS the
    whole corpus (entry ids are random hex, so a stored cursor cannot
    bound rows written after the interrupted run); rows already under the
    NEW key are authenticated with it and skipped (the loop's
    idempotency rule), and the stage/cursor/counters below are per-run
    observability, never resume input. The row is deleted in the same
    transaction that bumps the collection revisions at completion, so its
    presence always means "an interrupted rotation is resumable".
    """

    __tablename__ = "rekey_journal"
    __table_args__ = (Index("ix_rekey_journal_user", "user_id"),)

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(String(32))
    operation_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    request_digest: Mapped[str | None] = mapped_column(String(64), nullable=True)
    old_key_fingerprint: Mapped[str | None] = mapped_column(String(64), nullable=True)
    new_key_fingerprint: Mapped[str | None] = mapped_column(String(64), nullable=True)
    # "entries" | "insights" | "measures" | "done" — the stage whose INPUT
    # cursor is stored; a resumed run continues from it.
    stage: Mapped[str] = mapped_column(String(16), nullable=False, default="entries")
    entry_cursor: Mapped[str | None] = mapped_column(String(32), nullable=True)
    measure_cursor: Mapped[str | None] = mapped_column(String(32), nullable=True)
    entries_done: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=0, server_default=text("0")
    )
    insights_done: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=0, server_default=text("0")
    )
    measures_done: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=0, server_default=text("0")
    )
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow, onupdate=utcnow)
