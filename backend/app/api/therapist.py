"""Manage therapist registration, pairing, consent-gated patient reads and clinical
notes. Chart reads require an active patient grant and measure reads also require the
current disclosure. The therapist owns their encrypted notes. Account deletion on
either side removes the chart.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import os
from contextlib import AsyncExitStack, asynccontextmanager
from datetime import date as date_type, timedelta

from fastapi import APIRouter, Depends, Header, Query, Request, Response
from fastapi.responses import JSONResponse
from sqlalchemy import delete, distinct, func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import load_only, undefer

from ..cache import check_keyed_limit_without_count, make_rate_limiter, record_keyed_failure
from ..db import (
    is_foreign_key_violation as _is_fk_violation,
    is_unique_violation as _is_unique_violation,
    rowcount as db_rowcount,
)
from ..deps import (
    ApiError,
    ensure_no_rekey,
    get_session,
    require_sharing_enabled,
    require_therapist,
    require_therapist_account,
)
from ..locks import (
    UserLocks,
    lifecycle_locks,
    sharing_locks,
    sharing_patient_lock_key,
    sharing_therapist_lock_key,
)
from ..models import (
    AccessLog,
    Consent,
    ConsentEvent,
    Entry,
    Measure,
    PairingCode,
    RekeyJournal,
    TherapistNote,
    TherapistNoteRevision,
    User,
    new_id,
    utcnow,
)
from ..schemas import (
    AudioAttachmentOut,
    EntryOut,
    InsightsResponse,
    MeasureOut,
    NoteCreateRequest,
    NoteOut,
    NoteRekeyRequest,
    NoteRevisionOut,
    NoteUpdateRequest,
    PairingCodeResponse,
    PatientOut,
    TherapistAccessLogOut,
    TherapistMeResponse,
    TherapistPairingSasResponse,
    TherapistRegisterRequest,
    TokenResponse,
    WrapKeyRotateRequest,
    entry_out,
)
from ..security import sharing, tokens
from ..security.crypto import MIN_BLOB_SIZE
from ..security.deletion_tombstone import new_deletion_tombstone
from ..security.tokens import issue_token
from ..services import threshold
from ._audit import append_access_log, parse_access_log_cursor
from ._paging import (
    NEXT_OFFSET_HEADER as NEXT_OFFSET_HEADER,
    assert_expected_revision,
    collection_changed_error,
    emit_page_headers,
    parse_expected_revision,
    select_byte_page,
    verify_fetched_page,
)
from ._sharing_state import (
    MAX_RETAINED_RELATIONSHIPS_PER_ACCOUNT,
    PATIENTS_REVISION_HEADER,
    add_consent_event,
    advance_sharing_revisions,
)
from .account import _require_verifier
from .auth import AUTH_KEY_SIZE, SALT_BYTES, _auth_limiter, auth_work_slot, hash_verifier_off_loop
from .consents import MAX_PATIENTS_PER_THERAPIST, SHARING_DISCLOSURE_VERSION
from .entries import (
    ENTRIES_REVISION_HEADER,
    MAX_COLLECTION_REVISION,
    _blob_length as _entry_blob_length,
    audio_meta_map,
    current_entries_revision,
)
from .insights import _entry_dates, _latest_insight
from .measures import (
    MEASURE_PAGE_BLOB_BYTES,
    MEASURE_PAGE_LIMIT,
    MEASURES_REVISION_HEADER,
    _measure_blob_length,
    _measure_out,
    current_measures_revision,
)

router = APIRouter(
    prefix="/therapist",
    tags=["therapist"],
)

import logging  # noqa: E402

logger = logging.getLogger("mindpattern.therapist")

# How long a pairing code lives (single-use). Generated fresh per attempt;
# the portal displays it, the patient types it.
PAIRING_TTL_SECONDS = sharing.PAIRING_TTL_SECONDS

# Housekeeping horizon for dead pairing-code rows: consumed/expired codes
# are deleted lazily once they are past this age (the digest row itself is
# worthless, but rows should not accumulate forever).
PAIRING_RETENTION = timedelta(days=1)

# Notes are encrypted but still attacker-controlled storage. Keep one
# therapist/patient chart bounded independently of the journal quota so a
# compromised clinician session cannot turn a patient relationship into an
# unbounded database/response allocation. These values deliberately leave
# ample room for ordinary longitudinal notes (~32 MiB / 1,000 records).
MAX_NOTES_PER_PATIENT = 1_000
MAX_NOTE_BYTES_PER_PATIENT = 32 * 1024 * 1024
NOTES_PAGE_SIZE = 100
# Count historical revisions toward the chart quota so repeated edits cannot grow storage
# without bound.
MAX_NOTE_REVISIONS_PER_NOTE = 50
# Count pagination alone still permits a page of 100 near-maximum encrypted
# notes (over 100 MiB of raw ciphertext).  Bound a response independently of
# the chart-storage quota.  This is deliberately above one accepted note, so
# a valid single note can always be retrieved rather than making a chart
# unrecoverable after a limit change.
NOTES_PAGE_BLOB_BYTES = 2 * 1024 * 1024

_note_locks = UserLocks()
MAX_PAIRING_CODE_ATTEMPTS = 5

# Therapist evidence is decrypted in a browser tab.  Unlike the patient's
# sync client, a portal drill-down must never materialize the account's full
# journal in one JSON response.  The byte budget applies to stored ciphertext
# before base64/JSON expansion, and the endpoint fetches blob values only
# after a small metadata page has passed both limits.
THERAPIST_ENTRY_PAGE_SIZE = 25
THERAPIST_ENTRY_RESPONSE_BLOB_BYTES = 2 * 1024 * 1024
NOTES_REVISION_HEADER = "X-Notes-Revision"


def _assert_custody_write(user: User, version: int | None) -> None:
    if version is None:
        if user.notes_keyring_blob is None:
            return
        raise ApiError(
            status_code=409,
            detail="upgrade the client before writing notes",
            code="upgrade_required",
        )
    if version != user.custody_version:
        raise ApiError(
            status_code=409, detail="notes custody changed; reload account", code="version_conflict"
        )


@asynccontextmanager
async def _notes_guard(session: AsyncSession, user: User):
    expected_epoch = user.token_epoch
    async with (
        lifecycle_locks.hold(f"llm-lifecycle:{user.id}"),
        _note_locks.hold(f"notes:{user.id}"),
    ):
        fresh = await session.get(User, user.id, populate_existing=True)
        if fresh is None or not fresh.is_active or fresh.token_epoch != expected_epoch:
            raise ApiError(status_code=401, detail="invalid token", code="unauthorized")
        yield


@asynccontextmanager
async def _note_chart_guard(session: AsyncSession, user: User, patient_id: str):
    async with _notes_guard(session, user):
        # The fresh therapist read reopens a transaction. Keep the lifecycle
        # fence, but release that connection before waiting on patient erasure.
        await session.commit()
        async with sharing_locks.hold(sharing_patient_lock_key(patient_id)):
            yield


async def _current_notes_revision(session: AsyncSession, therapist_id: str) -> int:
    """Load the therapist-global note snapshot marker.

    A global marker intentionally invalidates a continuation when the same
    therapist changes a different chart: it is conservative, but it avoids
    lost increments across independently locked patient charts.
    """
    revision = await session.scalar(select(User.notes_revision).where(User.id == therapist_id))
    if revision is None:
        raise collection_changed_error("notes", NOTES_REVISION_HEADER)
    return int(revision)


async def _increment_notes_revision(session: AsyncSession, therapist: User) -> int:
    """Atomically advance the therapist-global note marker with a write."""
    result = await session.execute(
        update(User)
        .where(User.id == therapist.id, User.notes_revision < MAX_COLLECTION_REVISION)
        .values(notes_revision=User.notes_revision + 1)
    )
    if db_rowcount(result) != 1:
        # Keep a note mutation and its marker indivisible: an unmarked write
        # would allow an offset continuation to silently drift.
        raise ApiError(
            status_code=503,
            detail="unable to advance notes revision; retry shortly",
            code="service_unavailable",
            headers={"Retry-After": "1"},
        )
    await session.refresh(therapist, attribute_names=["notes_revision"])
    return therapist.notes_revision


MAX_WRAP_KEY_BLOB_BYTES = 1024  # b64 cap mirrors schemas; decoded bound

_b64_error = (binascii.Error, ValueError)


def _decode_b64(value: str, what: str) -> bytes:
    try:
        return base64.b64decode(value, validate=True)
    except _b64_error:
        raise ApiError(
            status_code=422, detail=f"{what} must be base64", code="validation_error"
        ) from None


async def _audit(session: AsyncSession, actor: User, user_id: str, action: str) -> None:
    """Append the therapist's action to the patient's chained access log."""
    await append_access_log(
        session, actor_id=actor.id, actor_role=actor.role, user_id=user_id, action=action
    )


def _disclosure_outdated_response() -> JSONResponse:
    """Return the current disclosure version with a 409 so the client can request
    renewed consent.
    """
    return JSONResponse(
        status_code=409,
        content={
            "detail": (
                "sharing disclosure is outdated; this consent does not cover "
                "measures. The patient must review the updated disclosure and "
                "re-consent."
            ),
            "code": "disclosure_outdated",
            "meta": {"sharing_disclosure_version": SHARING_DISCLOSURE_VERSION},
        },
    )


# --- registration & self ------------------------------------------------------


@router.post(
    "/register",
    response_model=TokenResponse,
    status_code=201,
    dependencies=[
        Depends(require_sharing_enabled),
        Depends(make_rate_limiter("therapist-register", "auth_rate_limit", "auth_rate_window")),
    ],
)
async def register_therapist(
    body: TherapistRegisterRequest,
    request: Request,
    session: AsyncSession = Depends(get_session),
    x_therapist_enrollment_token: str | None = Header(default=None),
):
    """Create a therapist account with its public P-256 sharing key and encrypted
    private key.
    """
    settings = request.app.state.settings
    # In non-development deployments, sharing can only be explicitly enabled
    # with a controlled enrollment secret (Settings rejects an enabled
    # production feature without one). This is an operator provisioning gate,
    # not a claim that a free-form display name proves clinical credentials.
    expected_enrollment = settings.therapist_enrollment_token.strip()
    if expected_enrollment:
        provided_enrollment = (
            x_therapist_enrollment_token if isinstance(x_therapist_enrollment_token, str) else ""
        )
        if not hmac.compare_digest(provided_enrollment.encode(), expected_enrollment.encode()):
            raise ApiError(status_code=404, detail="not found", code="not_found")
    username_key = f"register-name:{body.username}"
    check_keyed_limit_without_count(
        request, username_key, settings.auth_rate_limit, settings.auth_rate_window
    )
    try:
        salt_bytes = base64.b64decode(body.salt, validate=True)
        verifier_bytes = base64.b64decode(body.verifier, validate=True)
    except _b64_error:
        raise ApiError(
            status_code=422, detail="salt and verifier must be base64", code="validation_error"
        ) from None
    if len(salt_bytes) != SALT_BYTES:
        raise ApiError(
            status_code=422,
            detail=f"salt must be exactly {SALT_BYTES} bytes",
            code="validation_error",
        )
    if len(verifier_bytes) != AUTH_KEY_SIZE:
        raise ApiError(
            status_code=422,
            detail=f"verifier must be {AUTH_KEY_SIZE} bytes",
            code="validation_error",
        )
    try:
        sharing.validate_public_key_b64(body.wrap_pub_key)
    except sharing.SharingError as exc:
        raise ApiError(status_code=422, detail=str(exc), code="validation_error") from None
    key_blob = _decode_b64(body.wrap_key_blob, "wrap_key_blob")
    if not MIN_BLOB_SIZE <= len(key_blob) <= MAX_WRAP_KEY_BLOB_BYTES:
        raise ApiError(
            status_code=422,
            detail=f"wrap_key_blob must be {MIN_BLOB_SIZE}-{MAX_WRAP_KEY_BLOB_BYTES} bytes",
            code="validation_error",
        )

    scrypt_server_salt = os.urandom(16)
    new_cost = settings.scrypt_n
    async with auth_work_slot(request):
        verifier_hash = await hash_verifier_off_loop(
            verifier_bytes,
            scrypt_server_salt,
            limiter=_auth_limiter(request),
            n=new_cost,
        )
    existing = await session.execute(select(User).where(User.username == body.username))
    if existing.scalar_one_or_none() is not None:
        record_keyed_failure(request, username_key, settings.auth_rate_window)
        raise ApiError(status_code=409, detail="username already taken", code="conflict")

    user = User(
        username=body.username,
        salt=body.salt,
        verifier=verifier_hash,
        scrypt_salt=scrypt_server_salt,
        scrypt_verifier_n=new_cost,
        role="therapist",
        display_name=body.display_name,
        wrap_pub_key=body.wrap_pub_key,
        wrap_key_blob=key_blob,
        age_attestation_version=body.age_attestation,
        age_attested_at=utcnow(),
    )
    session.add(user)
    try:
        await session.flush()
        await append_access_log(
            session,
            actor_id=user.id,
            actor_role="therapist",
            user_id=user.id,
            action="account_created",
            allow_new_chain=True,
        )
        response = TokenResponse(
            token=issue_token(
                user.id,
                settings.auth_token_secret,
                settings.token_ttl_seconds,
                epoch=user.token_epoch,
                purpose=tokens.PURPOSE_THERAPIST,
                ksv=settings.auth_secret_version,
            ),
            user_id=user.id,
            expires_in=settings.token_ttl_seconds,
            role="therapist",
            mfa_enrollment_required=True,
        )
        await session.commit()
    except IntegrityError as exc:
        await session.rollback()
        record_keyed_failure(request, username_key, settings.auth_rate_window)
        raise ApiError(status_code=409, detail="username already taken", code="conflict") from exc
    return response


@router.get(
    "/me",
    response_model=TherapistMeResponse,
    dependencies=[
        Depends(require_sharing_enabled),
        Depends(make_rate_limiter("therapist-me", "read_rate_limit", "read_rate_window")),
    ],
)
async def therapist_me(
    user: User = Depends(require_therapist_account),
) -> TherapistMeResponse:
    """Everything the portal needs to unlock its wrap key locally (the
    blob is decryptable only with the therapist's password-derived KEK)."""
    return TherapistMeResponse(
        user_id=user.id,
        notes_keyring_blob=base64.b64encode(bytes(user.notes_keyring_blob)).decode("ascii")
        if user.notes_keyring_blob is not None
        else None,
        custody_version=user.custody_version,
        username=user.username,
        display_name=user.display_name or user.username,
        wrap_pub_key=user.wrap_pub_key or "",
        wrap_key_blob=base64.b64encode(bytes(user.wrap_key_blob or b"")).decode("ascii"),
        totp_enabled=user.totp_enabled is True,
    )


@router.put(
    "/wrap-key",
    status_code=204,
    dependencies=[
        Depends(require_sharing_enabled),
        Depends(make_rate_limiter("therapist-wrap-rotate", "auth_rate_limit", "auth_rate_window")),
    ],
)
async def rotate_wrap_key(
    body: WrapKeyRotateRequest,
    request: Request,
    user: User = Depends(require_therapist_account),
    session: AsyncSession = Depends(get_session),
    x_account_verifier: str | None = Header(default=None),
):
    """Replace the therapist's sharing key after password verification and a current
    notes-custody version check. Repairing the private wrap for the same public key
    preserves grants and sessions. Replacing the public key revokes active grants and
    retires sessions. Patients must verify and pair with the new identity. Use the
    therapist password endpoint for a password change.
    """
    verifier = x_account_verifier if isinstance(x_account_verifier, str) else None
    if verifier is None:
        raise ApiError(
            status_code=422,
            detail="account verifier required (X-Account-Verifier header)",
            code="validation_error",
        )
    # Capture the authenticated epoch before the lock wait so a concurrent logout or
    # rotation is detectable.
    expected_epoch = user.token_epoch
    await _require_verifier(user, verifier, request, session)
    try:
        sharing.validate_public_key_b64(body.wrap_pub_key)
    except sharing.SharingError as exc:
        raise ApiError(status_code=422, detail=str(exc), code="validation_error") from None
    key_blob = _decode_b64(body.wrap_key_blob, "wrap_key_blob")
    if not MIN_BLOB_SIZE <= len(key_blob) <= MAX_WRAP_KEY_BLOB_BYTES:
        raise ApiError(
            status_code=422,
            detail=f"wrap_key_blob must be {MIN_BLOB_SIZE}-{MAX_WRAP_KEY_BLOB_BYTES} bytes",
            code="validation_error",
        )
    # Grants and content reads take this lock first, so no patient flow
    # can read the old public half mid-swap.
    async with (
        lifecycle_locks.hold(f"llm-lifecycle:{user.id}"),
        sharing_locks.hold(sharing_therapist_lock_key(user.id)),
        AsyncExitStack() as grant_guards,
    ):
        fresh = (
            (
                await session.execute(
                    select(User).where(User.id == user.id).execution_options(populate_existing=True)
                )
            )
            .scalars()
            .first()
        )
        if fresh is None or not fresh.is_active:
            raise ApiError(status_code=404, detail="account not found", code="not_found")
        if fresh.token_epoch != expected_epoch:
            # Recheck the current account and epoch before committing this change.
            raise ApiError(status_code=401, detail="invalid token", code="unauthorized")
        if fresh.notes_keyring_blob is None:
            raise ApiError(
                status_code=409,
                detail="install notes custody before rotating sharing keys",
                code="conflict",
            )
        if body.expected_custody_version != fresh.custody_version:
            raise ApiError(
                status_code=409, detail="custody changed; reload account", code="conflict"
            )
        if body.wrap_pub_key != fresh.wrap_pub_key:
            await session.execute(
                update(PairingCode)
                .where(PairingCode.therapist_id == fresh.id, PairingCode.consumed_at.is_(None))
                .values(consumed_at=utcnow())
            )
            # A compromised sharing identity is replaced, not archived. Its
            # existing wraps cannot be opened by the replacement identity.
            active_rows = (
                await session.execute(
                    select(
                        Consent.id,
                        Consent.user_id,
                        Consent.disclosure,
                        Consent.share_voice,
                    )
                    .where(Consent.therapist_id == fresh.id, Consent.status == "active")
                    .limit(MAX_PATIENTS_PER_THERAPIST + 1)
                )
            ).all()
            if len(active_rows) > MAX_PATIENTS_PER_THERAPIST:
                raise ApiError(
                    status_code=413,
                    detail="active sharing exceeds the supported rotation size",
                    code="payload_too_large",
                )
            active_patients = [row.user_id for row in active_rows]
            active_by_patient = {row.user_id: row for row in active_rows}
            changed_patients: list[str] = []
            for patient_id in sorted(active_patients):
                if (
                    await session.scalar(
                        select(RekeyJournal.id).where(RekeyJournal.user_id == patient_id).limit(1)
                    )
                    is not None
                ):
                    raise ApiError(
                        status_code=409,
                        detail="an active patient must finish their pending key rotation first",
                        code="rekey_in_progress",
                    )
            # The therapist sharing fence blocks every content read/grant.
            # Patient-only revocation/rewrap is fenced separately per pair.
            await session.commit()  # release read connection before waiting on pair locks
            for patient_id in sorted(active_patients):
                await grant_guards.enter_async_context(
                    sharing_locks.hold(sharing_patient_lock_key(patient_id))
                )
                changed = await session.execute(
                    update(Consent)
                    .where(
                        Consent.therapist_id == fresh.id,
                        Consent.user_id == patient_id,
                        Consent.status == "active",
                    )
                    .values(
                        status="revoked",
                        revoked_at=utcnow(),
                        ephemeral_pub=None,
                        wrapped_key=None,
                        summary_blob=None,
                        summary_eph_pub=None,
                        summary_updated_at=None,
                        share_voice=False,
                    )
                    .returning(Consent.id)
                )
                changed_id = changed.scalar_one_or_none()
                if changed_id is None:
                    continue
                previous = active_by_patient[patient_id]
                await add_consent_event(
                    session,
                    ConsentEvent(
                        user_id=patient_id,
                        kind="sharing",
                        action="withdrawn",
                        disclosure=previous.disclosure,
                        consent_id=changed_id,
                        share_voice=bool(previous.share_voice),
                        occurred_at=utcnow(),
                    ),
                    permission_increasing=False,
                )
                await _audit(session, fresh, patient_id, "sharing_identity_revoke")
                changed_patients.append(patient_id)
            if changed_patients:
                await advance_sharing_revisions(
                    session,
                    patient_ids=changed_patients,
                    therapist_ids=[fresh.id],
                )
            fresh.token_epoch += 1
        fresh.wrap_pub_key = body.wrap_pub_key
        fresh.wrap_key_blob = key_blob
        await _audit(session, fresh, fresh.id, "wrap_key_rotate")
        await session.commit()


@router.get(
    "/access-log",
    response_model=list[TherapistAccessLogOut],
    dependencies=[
        Depends(require_sharing_enabled),
        Depends(make_rate_limiter("therapist-access-log", "read_rate_limit", "read_rate_window")),
    ],
)
async def read_own_access_log(
    response: Response,
    user: User = Depends(require_therapist),
    session: AsyncSession = Depends(get_session),
    limit: int = Query(default=50, ge=1, le=200),
    cursor: str | None = Query(default=None),
):
    """Return this therapist's logged actions, newest first. Each patient action
    includes the patient's available display name. Follow X-Next-Cursor while older
    rows remain.
    """
    from sqlalchemy import or_

    query = (
        select(AccessLog, User)
        .join(User, AccessLog.user_id == User.id, isouter=True)
        .where(AccessLog.actor_id == user.id)
        .order_by(AccessLog.at.desc(), AccessLog.id.desc())
    )
    if cursor:
        # Require a timezone-aware cursor to keep pagination independent of the host
        # timezone.
        cursor_at, cursor_id = parse_access_log_cursor(cursor)
        query = query.where(
            or_(
                AccessLog.at < cursor_at,
                (AccessLog.at == cursor_at) & (AccessLog.id < cursor_id),
            )
        )
    rows = (await session.execute(query.limit(limit + 1))).all()
    if len(rows) > limit:
        response.headers["X-Next-Cursor"] = (
            f"{rows[limit - 1][0].at.isoformat()}|{rows[limit - 1][0].id}"
        )
        rows = rows[:limit]
    return [
        TherapistAccessLogOut(
            at=row.AccessLog.at,
            action=row.AccessLog.action,
            patient_name=(
                None
                if row.User is None or row.AccessLog.user_id == user.id
                else (row.User.display_name or row.User.username)
            ),
        )
        for row in rows
    ]


@router.delete(
    "/account",
    status_code=204,
    dependencies=[
        # Account deletion remains available when therapist sharing is disabled.
        Depends(
            make_rate_limiter("therapist-account-delete", "auth_rate_limit", "auth_rate_window")
        ),
    ],
)
async def delete_therapist_account(
    request: Request,
    user: User = Depends(require_therapist_account),
    session: AsyncSession = Depends(get_session),
    x_account_verifier: str | None = Header(default=None),
):
    """Retire a therapist immediately, then purge child rows in pages."""
    verifier = x_account_verifier if isinstance(x_account_verifier, str) else None
    if verifier is None:
        raise ApiError(
            status_code=422,
            detail="account verifier required (X-Account-Verifier header)",
            code="validation_error",
        )
    # Capture the authenticated epoch before the lock wait so a concurrent logout or
    # rotation is detectable.
    expected_epoch = user.token_epoch
    await _require_verifier(user, verifier, request, session)
    # Therapist content reads and grants take this lock first, so a deletion
    # cannot commit between their consent decision and response assembly.
    async with (
        lifecycle_locks.hold(f"llm-lifecycle:{user.id}"),
        sharing_locks.hold(sharing_therapist_lock_key(user.id)),
    ):
        # Recheck the current account and epoch before committing this change.
        fresh = (
            (
                await session.execute(
                    select(User).where(User.id == user.id).execution_options(populate_existing=True)
                )
            )
            .scalars()
            .first()
        )
        if fresh is None or not fresh.is_active:
            raise ApiError(status_code=404, detail="account not found", code="not_found")
        if fresh.token_epoch != expected_epoch:
            raise ApiError(status_code=401, detail="invalid token", code="unauthorized")
        # Record the terminal action in the deletion transaction. Audit identifiers survive
        # the account cascade.
        await append_access_log(
            session,
            actor_id=user.id,
            actor_role=user.role,
            user_id=user.id,
            action="account_deleted",
        )
        session.add(
            new_deletion_tombstone(
                fresh,
                secret=request.app.state.settings.auth_token_secret,
                auth_secret_version=request.app.state.settings.auth_secret_version,
                now=utcnow(),
            )
        )
        from ..services.account_deletion import (
            purge_one_account_page,
            stage_account_deletion,
        )

        stage_account_deletion(session, fresh)
        await session.commit()
        try:
            # Keep cleanup transaction state separate from the request
            # session whose committed terminal audit row must still flush to
            # the append-only journal after the response.
            async with request.app.state.sessionmaker() as purge_session:
                progress = await purge_one_account_page(
                    purge_session,
                    request.app.state.settings,
                    owner_id=user.id,
                )
                await purge_session.commit()
            request.app.state.account_deletion_backlog = progress.backlog
        except Exception:  # noqa: BLE001 - logical erasure already committed
            request.app.state.account_deletion_backlog = True
            logger.error("bounded therapist purge deferred to background worker")
        request.app.state.account_deletion_wakeup.set()


# --- pairing ------------------------------------------------------------------


@router.post(
    "/pairing-codes",
    response_model=PairingCodeResponse,
    status_code=201,
    dependencies=[
        Depends(require_sharing_enabled),
        Depends(make_rate_limiter("pairing-create", "auth_rate_limit", "auth_rate_window")),
    ],
)
async def create_pairing_code(
    request: Request,
    user: User = Depends(require_therapist),
    session: AsyncSession = Depends(get_session),
):
    now = utcnow()
    therapist_id = user.id
    recipient_key = user.wrap_pub_key
    # Retention is intentionally NOT request-path housekeeping.  Pairing
    # issuance performs only its bounded insert/retry work; scheduled
    # maintenance owns deterministic cleanup batches.
    for _ in range(MAX_PAIRING_CODE_ATTEMPTS):
        code = sharing.generate_pairing_code()
        row = PairingCode(
            therapist_id=therapist_id,
            recipient_key=recipient_key,
            # The pairing digest derivation keeps outstanding codes redeemable across
            # secret upgrades.
            code_hash=sharing.pairing_code_digest(code, request.app.state.settings.pairing_secret),
            created_at=now,
            expires_at=now + timedelta(seconds=PAIRING_TTL_SECONDS),
        )
        session.add(row)
        try:
            await session.commit()
            return PairingCodeResponse(code=code, expires_in=PAIRING_TTL_SECONDS)
        except IntegrityError as exc:
            await session.rollback()
            if not _is_unique_violation(exc):
                raise
            # The database constraint is the authority across sessions and
            # hosts. Draw again; this is bounded so a broken RNG/mock cannot
            # turn a request into an endless DB retry loop.
    raise ApiError(
        status_code=503,
        detail="unable to allocate a unique pairing code; retry shortly",
        code="service_unavailable",
        headers={"Retry-After": "1"},
    )


@router.get(
    "/pairing/sas",
    response_model=TherapistPairingSasResponse,
    dependencies=[
        Depends(require_sharing_enabled),
        Depends(make_rate_limiter("pairing-sas", "auth_rate_limit", "auth_rate_window")),
    ],
)
async def pairing_sas(
    request: Request,
    user: User = Depends(require_therapist),
    session: AsyncSession = Depends(get_session),
    patient_user_id: str = Query(min_length=1, max_length=32),
    x_pairing_code: str | None = Header(default=None),
):
    """Return the six-digit comparison string and wrap-key fingerprint for a live code
    belonging to this therapist. Supply the patient account ID in the query and the
    pairing code in the X-Pairing-Code header. Compare both values with the patient's
    screen before confirming the grant. Unavailable codes return 404.
    """
    code = sharing.normalize_pairing_code(x_pairing_code if isinstance(x_pairing_code, str) else "")
    if not code:
        raise ApiError(status_code=404, detail="pairing code not found", code="not_found")
    digest = sharing.pairing_code_digest(code, request.app.state.settings.pairing_secret)
    row = (
        (
            await session.execute(
                select(PairingCode)
                .where(
                    PairingCode.code_hash == digest,
                    PairingCode.therapist_id == user.id,
                    PairingCode.consumed_at.is_(None),
                )
                .order_by(PairingCode.expires_at.desc())
                .limit(1)
            )
        )
        .scalars()
        .first()
    )
    now = utcnow()
    if (
        row is None
        or row.expires_at <= now
        or not user.wrap_pub_key
        or row.recipient_key != user.wrap_pub_key
    ):
        raise ApiError(status_code=404, detail="pairing code not found", code="not_found")
    try:
        wrap_pub_der = sharing.validate_public_key_b64(user.wrap_pub_key)
    except sharing.SharingError:
        raise ApiError(status_code=404, detail="pairing code not found", code="not_found") from None
    return TherapistPairingSasResponse(
        sas=sharing.pairing_sas(code, wrap_pub_der, patient_user_id),
        wrap_key_fingerprint=sharing.wrap_key_fingerprint(wrap_pub_der),
        expires_in=max(1, int((row.expires_at - now).total_seconds())),
    )


# --- patient reads ------------------------------------------------------------


@asynccontextmanager
async def _therapist_sharing_guard(session: AsyncSession, therapist: User):
    """Fence data reads against retirement of the authenticated therapist."""

    expected_epoch = therapist.token_epoch
    async with sharing_locks.hold(sharing_therapist_lock_key(therapist.id)):
        fresh = await session.get(User, therapist.id, populate_existing=True)
        if fresh is None or not fresh.is_active or fresh.token_epoch != expected_epoch:
            raise ApiError(status_code=401, detail="invalid token", code="unauthorized")
        yield fresh


async def _active_consent(
    session: AsyncSession, therapist: User, user_id: str, *, status_only: bool = False
) -> Consent:
    """Resolve an active grant for an active patient. Missing, revoked and inaccessible
    grants receive the same 404.
    """
    if len(user_id) > 32:
        raise ApiError(status_code=404, detail="patient not found", code="not_found")
    query = (
        select(Consent)
        .join(User, Consent.user_id == User.id)
        .where(
            Consent.therapist_id == therapist.id,
            Consent.user_id == user_id,
            User.is_active.is_(True),
        )
    )
    if status_only:
        query = query.options(load_only(Consent.status, Consent.share_voice, raiseload=True))
    consent = (await session.execute(query)).scalars().first()
    if consent is None or consent.status != "active":
        raise ApiError(status_code=404, detail="patient not found", code="not_found")
    await ensure_no_rekey(session, user_id)
    return consent


@router.get(
    "/patients",
    response_model=list[PatientOut],
    dependencies=[
        Depends(require_sharing_enabled),
        Depends(make_rate_limiter("therapist-patients", "read_rate_limit", "read_rate_window")),
    ],
)
async def list_patients(
    request: Request,
    response: Response,
    user: User = Depends(require_therapist),
    session: AsyncSession = Depends(get_session),
    limit: int = Query(default=100, ge=1, le=200),
    offset: int = Query(default=0, ge=0, le=MAX_RETAINED_RELATIONSHIPS_PER_ACCOUNT),
    expected_revision: str | None = Query(default=None),
):
    out: list[PatientOut] = []
    expected = parse_expected_revision(expected_revision)
    # A list includes each active grant's wrapped data key.  Take the same
    # therapist->patient order as content reads and re-read each pair under
    # its patient fence; otherwise a revoke could clear the key just after a
    # bulk SELECT but before this endpoint returns it.
    async with _therapist_sharing_guard(session, user) as user:
        revision = int(
            await session.scalar(select(User.patients_revision).where(User.id == user.id)) or 0
        )
        assert_expected_revision(
            expected,
            revision,
            collection="patients",
            header_name=PATIENTS_REVISION_HEADER,
        )
        inactive_relationship = await session.scalar(
            select(Consent.id)
            .join(User, Consent.user_id == User.id)
            .where(Consent.therapist_id == user.id, User.is_active.is_(False))
            .limit(1)
        )
        if inactive_relationship is not None:
            raise collection_changed_error("patients", PATIENTS_REVISION_HEADER, revision)
        # Only active grants count toward the caseload limit. Retain revoked grants for
        # disclosure history.
        active_count = int(
            (
                await session.execute(
                    select(func.count(Consent.id))
                    .join(User, Consent.user_id == User.id)
                    .where(
                        Consent.therapist_id == user.id,
                        Consent.status == "active",
                        User.is_active.is_(True),
                    )
                )
            ).scalar_one()
        )
        if active_count > MAX_PATIENTS_PER_THERAPIST:
            raise ApiError(
                status_code=413,
                detail="patient list exceeds the supported caseload size",
                code="payload_too_large",
            )
        retained_count = int(
            await session.scalar(
                select(func.count(Consent.id))
                .join(User, Consent.user_id == User.id)
                .where(Consent.therapist_id == user.id, User.is_active.is_(True))
            )
            or 0
        )
        if retained_count > MAX_RETAINED_RELATIONSHIPS_PER_ACCOUNT:
            raise ApiError(
                status_code=413,
                detail="retained patient history exceeds the supported list size",
                code="payload_too_large",
            )
        # Retained relationship history is paged.  Only this bounded page is
        # existence-checked, audited, and guarded by per-patient fences.
        rows = (
            await session.execute(
                select(Consent, User)
                .join(User, Consent.user_id == User.id)
                .where(
                    Consent.therapist_id == user.id,
                    User.is_active.is_(True),
                )
                .order_by(Consent.granted_at.desc(), Consent.id.desc())
                .offset(offset)
                .limit(limit + 1)
            )
        ).all()
        has_more = len(rows) > limit
        if has_more:
            rows = rows[:limit]
        await session.commit()
        # Revoked grants expose terminal metadata only. Commit their read receipts before
        # processing active patients.
        revoked_by_id: dict[str, PatientOut] = {}
        for row in rows:
            consent, patient = row.Consent, row.User
            if consent.status == "active":
                continue
            revoked_by_id[patient.id] = PatientOut(
                user_id=patient.id,
                username=patient.username,
                status=consent.status,
                granted_at=consent.granted_at,
                revoked_at=consent.revoked_at,
                ephemeral_pub=None,
                wrapped_key=None,
                summary_blob=None,
                summary_eph_pub=None,
                summary_updated_at=None,
            )
            await _audit(session, user, consent.user_id, "list_patients")
        if revoked_by_id:
            await session.commit()
        # SECOND PASS — active grants only: these serve key material and
        # summaries, so each pair is re-read under its patient fence.
        active_by_id: dict[str, PatientOut] = {}
        for row in rows:
            consent = row.Consent
            if consent.status != "active":
                continue
            patient_id = consent.user_id
            async with sharing_locks.hold(sharing_patient_lock_key(patient_id)):
                fresh = (
                    await session.execute(
                        select(Consent, User)
                        .join(User, Consent.user_id == User.id)
                        .where(
                            Consent.therapist_id == user.id,
                            Consent.user_id == patient_id,
                            # Deactivated patients must no longer expose grant material
                            # through the roster.
                            User.is_active.is_(True),
                        )
                        .execution_options(populate_existing=True)
                    )
                ).first()
                if fresh is None:
                    # A concurrent account deletion (or deactivation) can
                    # remove the pair between the ID list and its
                    # per-patient fence.
                    await session.commit()
                    continue
                consent, patient = fresh.Consent, fresh.User
                active = consent.status == "active"
                # Omit old summaries when the patient has deleted every entry.
                insight_phase = False
                if active:
                    dates = await _entry_dates(session, patient_id)
                    insight_phase = threshold.evaluate(dates).phase is threshold.Phase.INSIGHT
                # Require a disclosure that covers summaries even when an older grant has
                # stored summary material.
                serve_summary = (
                    active and insight_phase and consent.disclosure == SHARING_DISCLOSURE_VERSION
                )
                active_by_id[patient.id] = PatientOut(
                    user_id=patient.id,
                    username=patient.username,
                    status=consent.status,
                    granted_at=consent.granted_at,
                    revoked_at=consent.revoked_at,
                    # Key material only while the grant lives.
                    ephemeral_pub=consent.ephemeral_pub if active else None,
                    wrapped_key=(
                        base64.b64encode(bytes(consent.wrapped_key)).decode("ascii")
                        if active and consent.wrapped_key is not None
                        else None
                    ),
                    # Same rule for the caseload summary — plus the live
                    # phase gate above: encrypted to this therapist, gone
                    # the moment the grant does OR the account leaves the
                    # insight phase.
                    summary_blob=(
                        base64.b64encode(bytes(consent.summary_blob)).decode("ascii")
                        if serve_summary and consent.summary_blob is not None
                        else None
                    ),
                    summary_eph_pub=consent.summary_eph_pub if serve_summary else None,
                    summary_updated_at=consent.summary_updated_at if serve_summary else None,
                    share_voice=bool(consent.share_voice) if active else None,
                )
                # Record one read per patient because each roster row can disclose that
                # patient's summary.
                await _audit(session, user, patient_id, "list_patients")
                await session.commit()
        # The two passes are an implementation detail of the audit-durability
        # fix; the response keeps the ORIGINAL bulk-read order (granted_at
        # DESC) that a single interleaved loop used to produce.
        for row in rows:
            rendered = revoked_by_id.get(row.Consent.user_id) or active_by_id.get(
                row.Consent.user_id
            )
            if rendered is not None:
                out.append(rendered)
        final_revision_subquery = (
            select(User.patients_revision).where(User.id == user.id).scalar_subquery()
        )
        inactive_relationship_subquery = (
            select(Consent.id)
            .join(User, Consent.user_id == User.id)
            .where(Consent.therapist_id == user.id, User.is_active.is_(False))
            .limit(1)
            .scalar_subquery()
        )
        final_revision_value, inactive_relationship = (
            await session.execute(select(final_revision_subquery, inactive_relationship_subquery))
        ).one()
        final_revision = int(final_revision_value or 0)
        # Never emit a continuation whose scan cardinality differs from the
        # response. A sanctioned deletion/revocation advances the revision;
        # this explicit cardinality guard also fails closed on out-of-band
        # database changes.
        if final_revision != revision or len(out) != len(rows) or inactive_relationship is not None:
            raise collection_changed_error("patients", PATIENTS_REVISION_HEADER, final_revision)
        emit_page_headers(
            response,
            revision=revision,
            header_name=PATIENTS_REVISION_HEADER,
            has_more=has_more,
            rows_returned=len(rows),
            offset=offset,
        )
    return out


@router.head(
    "/patients/{user_id}/insights",
    status_code=204,
    responses={
        204: {
            "headers": {
                "X-Share-Voice": {
                    "description": "Whether this patient currently shares voice recordings with this clinician.",
                    "schema": {"type": "string", "enum": ["true", "false"]},
                }
            }
        }
    },
    dependencies=[
        Depends(require_sharing_enabled),
        Depends(make_rate_limiter("therapist-insights", "read_rate_limit", "read_rate_window")),
    ],
)
async def check_patient_sharing(
    user_id: str,
    user: User = Depends(require_therapist),
    session: AsyncSession = Depends(get_session),
) -> Response:
    """Revalidate chart and voice access without reading patient content."""
    if len(user_id) > 32:
        raise ApiError(status_code=404, detail="patient not found", code="not_found")
    async with _therapist_sharing_guard(session, user) as user:
        async with sharing_locks.hold(sharing_patient_lock_key(user_id)):
            consent = await _active_consent(session, user, user_id, status_only=True)
            return Response(
                status_code=204,
                headers={"X-Share-Voice": "true" if consent.share_voice else "false"},
            )


@router.get(
    "/patients/{user_id}/insights",
    response_model=InsightsResponse,
    dependencies=[
        Depends(require_sharing_enabled),
        Depends(make_rate_limiter("therapist-insights", "read_rate_limit", "read_rate_window")),
    ],
)
async def read_patient_insights(
    request: Request,
    user_id: str,
    user: User = Depends(require_therapist),
    session: AsyncSession = Depends(get_session),
):
    """The patient's pattern view — byte-identical shape to the patient's
    own GET /insights (threshold summary + encrypted patterns blob), so
    the portal decrypts with the same AAD path the mobile app uses."""
    if len(user_id) > 32:
        raise ApiError(status_code=404, detail="patient not found", code="not_found")
    # Consent revocation must serialize with the entire read decision and
    # response construction, not merely with the initial SELECT.  The
    # therapist key also fences therapist-account deletion.  Every path that
    # takes both sharing locks uses this fixed order to avoid lock cycles.
    async with _therapist_sharing_guard(session, user) as user:
        async with sharing_locks.hold(sharing_patient_lock_key(user_id)):
            consent = await _active_consent(session, user, user_id)
            await _audit(session, user, consent.user_id, "read_insights")
            rows = await _entry_dates(session, consent.user_id)
            state = threshold.evaluate(rows)
            latest = await _latest_insight(session, consent.user_id, "patterns")
            # Hide old observations after the last entry is deleted.
            blob = (
                base64.b64encode(bytes(latest.blob)).decode("ascii")
                if latest and state.phase is threshold.Phase.INSIGHT
                else None
            )
            response = InsightsResponse(
                phase=state.phase.value,
                active_days=state.active_days,
                streak=state.streak,
                days_remaining=state.days_remaining,
                blob=blob,
                # Echo the generation embedded in the encrypted payload for client replay
                # detection.
                state_seq=(
                    latest.state_seq
                    if latest is not None
                    else await session.scalar(
                        select(User.insight_reset_seq).where(User.id == consent.user_id)
                    )
                    or 0
                ),
            )
            await session.commit()  # the audit row
    return response


@router.get(
    "/patients/{user_id}/measures",
    response_model=list[MeasureOut],
    dependencies=[
        Depends(require_sharing_enabled),
        Depends(make_rate_limiter("therapist-measures", "read_rate_limit", "read_rate_window")),
    ],
)
async def read_patient_measures(
    user_id: str,
    response: Response,
    user: User = Depends(require_therapist),
    session: AsyncSession = Depends(get_session),
    limit: int = Query(default=200, ge=1, le=MEASURE_PAGE_LIMIT),
    offset: int = Query(default=0, ge=0, le=100_000),
    page_bytes: int | None = Query(default=None, ge=1, le=MEASURE_PAGE_BLOB_BYTES),
    expected_revision: str | None = None,
):
    """Return encrypted patient measures under an active grant and the current sharing
    disclosure. Older grants return 409 disclosure_outdated. Use page_bytes and
    X-Next-Offset to page by ciphertext size. Requests without a byte budget return
    413 for oversized pages. Pass X-Measures-Revision as expected_revision to detect
    concurrent changes.
    """
    expected = parse_expected_revision(expected_revision)
    if len(user_id) > 32:
        raise ApiError(status_code=404, detail="patient not found", code="not_found")
    out: list[MeasureOut] = []
    async with _therapist_sharing_guard(session, user) as user:
        async with sharing_locks.hold(sharing_patient_lock_key(user_id)):
            consent = await _active_consent(session, user, user_id)
            if consent.disclosure != SHARING_DISCLOSURE_VERSION:
                # Nothing was served: return the re-consent signal before
                # touching any ciphertext (and before any audit row — the
                # refusal exposed no patient data).
                return _disclosure_outdated_response()
            revision = await current_measures_revision(session, consent.user_id)
            assert_expected_revision(
                expected,
                revision,
                collection="measures",
                header_name=MEASURES_REVISION_HEADER,
            )
            await _audit(session, user, consent.user_id, "read_measures")
            # Ids + byte lengths first; full blobs are fetched only for the
            # rows that fit the response budget.
            metadata = (
                await session.execute(
                    select(Measure.id, _measure_blob_length(session).label("blob_bytes"))
                    .where(Measure.user_id == consent.user_id)
                    .order_by(
                        Measure.measure_date.desc(),
                        Measure.received_at.desc(),
                        Measure.id.desc(),
                    )
                    .offset(offset)
                    # One extra metadata row tells the portal whether it
                    # must follow a cursor without inferring from page
                    # length.
                    .limit(limit + 1)
                )
            ).all()
            requested = [(str(row[0]), int(row[1])) for row in metadata[:limit]]
            page = select_byte_page(
                requested,
                more_after_request=len(metadata) > limit,
                page_bytes=page_bytes,
                hard_budget=MEASURE_PAGE_BLOB_BYTES,
                collection="measure",
            )

            selected_ids = [row_id for row_id, _ in page.selected]
            rows: list[Measure] = []
            if selected_ids:
                rows = list(
                    (
                        await session.execute(
                            select(Measure).where(
                                Measure.user_id == consent.user_id,
                                Measure.id.in_(selected_ids),
                            )
                        )
                    )
                    .scalars()
                    .all()
                )
                # Commit the read receipt after fetching ciphertext. A consistency check
                # can still reject the response.
                await session.commit()
                rows = verify_fetched_page(
                    selected_ids,
                    rows,
                    byte_limit=page_bytes if page_bytes is not None else MEASURE_PAGE_BLOB_BYTES,
                    collection="measures",
                    header_name=MEASURES_REVISION_HEADER,
                    revision=revision,
                )

            out = [_measure_out(row) for row in rows]
            final_revision = await current_measures_revision(session, consent.user_id)
            if final_revision != revision:
                raise collection_changed_error("measures", MEASURES_REVISION_HEADER, final_revision)
            emit_page_headers(
                response,
                revision=revision,
                header_name=MEASURES_REVISION_HEADER,
                has_more=page.has_more,
                rows_returned=len(rows),
                offset=offset,
            )
            # Empty reads also produce a receipt. Commit it here if the ciphertext path did
            # not run.
            await session.commit()
    return out


@router.get(
    "/patients/{user_id}/entries",
    response_model=list[EntryOut],
    dependencies=[
        Depends(require_sharing_enabled),
        Depends(make_rate_limiter("therapist-entries", "read_rate_limit", "read_rate_window")),
    ],
)
async def read_patient_entries(
    user_id: str,
    response: Response,
    user: User = Depends(require_therapist),
    session: AsyncSession = Depends(get_session),
    since: date_type | None = Query(default=None),
    until: date_type | None = Query(default=None),
    offset: int = Query(default=0, ge=0, le=100_000),
    limit: int = Query(default=THERAPIST_ENTRY_PAGE_SIZE, ge=1, le=THERAPIST_ENTRY_PAGE_SIZE),
    page_bytes: int | None = Query(
        default=None,
        ge=1,
        le=THERAPIST_ENTRY_RESPONSE_BLOB_BYTES,
    ),
    expected_revision: str | None = None,
):
    """The patient's entries, paginated, with an ``until`` bound the
    patient endpoint never needed (the drill-down fetches a pattern's
    evidence window, not the whole journal).

    ``page_bytes`` is explicit modern-client opt-in to byte-truncated pages
    and ``X-Next-Offset``. Without it an older portal gets a clear 413 if its
    (already 25-row-capped) request would exceed the hard budget rather than
    silently ignoring a short page and losing later evidence.
    """
    expected = parse_expected_revision(expected_revision)
    if len(user_id) > 32:
        raise ApiError(status_code=404, detail="patient not found", code="not_found")
    result: list[EntryOut] = []
    async with _therapist_sharing_guard(session, user) as user:
        async with sharing_locks.hold(sharing_patient_lock_key(user_id)):
            consent = await _active_consent(session, user, user_id)
            revision = await current_entries_revision(session, consent.user_id)
            assert_expected_revision(
                expected,
                revision,
                collection="entries",
                header_name=ENTRIES_REVISION_HEADER,
            )
            await _audit(session, user, consent.user_id, "read_entries")
            # Fetch ids + byte lengths first. This stays bounded at 26 tiny
            # metadata rows rather than loading the former 500 full blobs;
            # only entries that fit the response budget are fetched below.
            query = select(Entry.id, _entry_blob_length(session).label("size")).where(
                Entry.user_id == consent.user_id
            )
            if since is not None:
                query = query.where(Entry.entry_date >= since)
            if until is not None:
                query = query.where(Entry.entry_date <= until)
            metadata = (
                await session.execute(
                    query.order_by(Entry.entry_date.asc(), Entry.received_at.asc(), Entry.id.asc())
                    .offset(offset)
                    # One extra metadata row tells the portal whether it
                    # must follow a cursor without inferring from page
                    # length.
                    .limit(limit + 1)
                )
            ).all()
            requested = [(str(row_id), int(raw_size)) for row_id, raw_size in metadata[:limit]]
            page = select_byte_page(
                requested,
                more_after_request=len(metadata) > limit,
                page_bytes=page_bytes,
                hard_budget=THERAPIST_ENTRY_RESPONSE_BLOB_BYTES,
                collection="evidence entry",
            )

            selected_ids = [row_id for row_id, _ in page.selected]
            rows: list[Entry] = []
            if selected_ids:
                rows = list(
                    (
                        await session.execute(
                            select(Entry).where(
                                Entry.user_id == consent.user_id,
                                Entry.id.in_(selected_ids),
                            )
                        )
                    )
                    .scalars()
                    .all()
                )
                # Commit the read receipt after fetching ciphertext. A consistency check
                # can still reject the response.
                await session.commit()
                # Detect page changes between metadata sizing and fetching before returning
                # a continuation cursor.
                rows = verify_fetched_page(
                    selected_ids,
                    rows,
                    byte_limit=(
                        page_bytes
                        if page_bytes is not None
                        else THERAPIST_ENTRY_RESPONSE_BLOB_BYTES
                    ),
                    collection="entries",
                    header_name=ENTRIES_REVISION_HEADER,
                    revision=revision,
                )

            # Base64 conversion is response construction too. Keep it inside
            # the consent fence; once the lock opens a revoke may return, and
            # this request must not newly materialize journal bytes from an
            # already-loaded ORM row after that linearization point.
            audio_meta = await audio_meta_map(
                session, consent.user_id, [row.client_entry_id for row in rows]
            )
            result = [entry_out(row, audio=audio_meta.get(row.client_entry_id)) for row in rows]
            final_revision = await current_entries_revision(session, consent.user_id)
            if final_revision != revision:
                raise collection_changed_error("entries", ENTRIES_REVISION_HEADER, final_revision)
            emit_page_headers(
                response,
                revision=revision,
                header_name=ENTRIES_REVISION_HEADER,
                has_more=page.has_more,
                rows_returned=len(rows),
                offset=offset,
            )
            # Empty reads also produce a receipt. Commit it here if the ciphertext path did
            # not run.
            await session.commit()
    return result


@router.get(
    "/patients/{user_id}/audio/{attachment_id}",
    response_model=AudioAttachmentOut,
    dependencies=[
        Depends(require_sharing_enabled),
        Depends(make_rate_limiter("therapist-audio", "read_rate_limit", "read_rate_window")),
    ],
)
async def read_patient_audio(
    user_id: str,
    attachment_id: str,
    request: Request,
    user: User = Depends(require_therapist),
    session: AsyncSession = Depends(get_session),
):
    """Fetch one of the patient's kept voice recordings for playback.

    Two independent gates beyond the ordinary consent wall:
      * the consent must carry ``share_voice`` — the patient's explicit,
        default-off grant that this therapist may hear the actual voice
        (tone is the most identifying PHI in the system); and
      * every successful fetch writes an ``audio_access`` audit row that
        survives in the patient's own access trail.

    The bytes are the same opaque client-side envelope the patient's app
    stored; the portal decrypts with the unwrapped data key exactly as it
    does for entries.
    """
    from ..models import AudioAttachment
    from ..services.audio_store import (
        AudioStoreError,
        advance_audio_revision,
        enqueue_audio_delete,
        get_audio_store_cached,
        store_for_object,
    )

    settings = request.app.state.settings
    # Disabling voice sharing must also prevent retrieval of recordings stored before
    # shutdown.
    if not bool(getattr(settings, "audio_enabled", False)):
        raise ApiError(status_code=404, detail="not found", code="not_found")
    if len(user_id) > 32:
        raise ApiError(status_code=404, detail="patient not found", code="not_found")
    store = get_audio_store_cached(settings)
    if store is None:
        raise ApiError(
            status_code=503,
            detail="audio storage is not configured on this server",
            code="audio_storage_unconfigured",
        )
    result: AudioAttachmentOut
    async with (
        lifecycle_locks.hold(f"llm-lifecycle:{user_id}"),
        _therapist_sharing_guard(session, user) as user,
    ):
        async with sharing_locks.hold(sharing_patient_lock_key(user_id)):
            consent = await _active_consent(session, user, user_id)
            if not consent.share_voice:
                raise ApiError(
                    status_code=403,
                    detail="patient has not shared voice recordings",
                    code="consent_voice_share_required",
                )
            row = await session.get(AudioAttachment, attachment_id, populate_existing=True)
            if row is None or row.user_id != consent.user_id:
                raise ApiError(status_code=404, detail="attachment not found", code="not_found")
            if row.expires_at <= utcnow():
                enqueue_audio_delete(session, row, store=store)
                await session.delete(row)
                await advance_audio_revision(session, user_id)
                await session.commit()
                raise ApiError(status_code=410, detail="recording expired", code="audio_expired")
            try:
                store = store_for_object(settings, row)
                blob = await store.get(row.storage_key, max_bytes=settings.audio_max_body_bytes)
            except AudioStoreError:
                logger.warning("audio object get failed")
                raise ApiError(
                    status_code=502,
                    detail="audio storage failed",
                    code="audio_storage_failed",
                ) from None
            await _audit(session, user, consent.user_id, "audio_access")
            # Commit the read receipt before constructing the response.
            await session.commit()
            result = AudioAttachmentOut(
                id=row.id,
                client_entry_id=row.client_entry_id,
                blob=base64.b64encode(blob).decode("ascii"),
                mime_type=row.mime_type,
                duration_seconds=row.duration_seconds,
                size_bytes=row.size_bytes,
                created_at=row.created_at,
                expires_at=row.expires_at,
            )
    return result


# --- notes --------------------------------------------------------------------


async def _note_target(session: AsyncSession, therapist: User, user_id: str) -> str:
    """The patient id a note may attach to: the (therapist, patient) pair
    must have a consent row — ANY status. Notes are the therapist's own
    record and outlive a revoke; the row is the proof this patient was
    ever legitimately connected to this therapist."""
    if len(user_id) > 32:
        raise ApiError(status_code=404, detail="patient not found", code="not_found")
    consent = (
        (
            await session.execute(
                select(Consent)
                .join(User, User.id == Consent.user_id)
                .where(
                    Consent.therapist_id == therapist.id,
                    Consent.user_id == user_id,
                    User.is_active.is_(True),
                )
                .with_for_update()
            )
        )
        .scalars()
        .first()
    )
    if consent is None:
        raise ApiError(status_code=404, detail="patient not found", code="not_found")
    return consent.user_id


def _note_out(row: TherapistNote) -> NoteOut:
    return NoteOut(
        id=row.id,
        client_note_id=row.client_note_id,
        pattern_pid=row.pattern_pid,
        blob=base64.b64encode(bytes(row.blob)).decode("ascii"),
        created_at=row.created_at,
        updated_at=row.updated_at,
        version=row.version if row.version is not None else 1,
    )


def _note_blob_length(session: AsyncSession):
    if session.bind.dialect.name == "postgresql":
        return func.octet_length(TherapistNote.blob)
    return func.length(TherapistNote.blob)


def _revision_blob_length(session: AsyncSession):
    if session.bind.dialect.name == "postgresql":
        return func.octet_length(TherapistNoteRevision.blob)
    return func.length(TherapistNoteRevision.blob)


async def _enforce_note_revision_cap(session: AsyncSession, note_id: str) -> None:
    """Retain the newest revisions up to the per-note cap inside the edit transaction."""
    keep_ids = (
        select(TherapistNoteRevision.id)
        .where(TherapistNoteRevision.note_id == note_id)
        .order_by(TherapistNoteRevision.created_at.desc(), TherapistNoteRevision.id.desc())
        .limit(MAX_NOTE_REVISIONS_PER_NOTE)
    )
    await session.execute(
        delete(TherapistNoteRevision).where(
            TherapistNoteRevision.note_id == note_id,
            TherapistNoteRevision.id.not_in(keep_ids),
        )
    )


async def _assert_note_quota(
    session: AsyncSession,
    therapist_id: str,
    patient_id: str,
    incoming: int,
    *,
    previous_size: int = 0,
    is_new: bool,
) -> None:
    """Check the chart's note and revision counts and total ciphertext size while
    holding its lock.
    """
    chart_note_ids = select(TherapistNote.id).where(
        TherapistNote.therapist_id == therapist_id,
        TherapistNote.user_id == patient_id,
    )
    size = func.octet_length if session.bind.dialect.name == "postgresql" else func.length
    note_bytes_total = (
        select(
            func.coalesce(
                func.sum(
                    _note_blob_length(session)
                    + func.coalesce(size(TherapistNote.migration_source_blob), 0)
                ),
                0,
            )
        )
        .where(TherapistNote.id.in_(chart_note_ids))
        .scalar_subquery()
    )
    revision_bytes_total = (
        select(
            func.coalesce(
                func.sum(
                    _revision_blob_length(session)
                    + func.coalesce(size(TherapistNoteRevision.migrated_blob), 0)
                ),
                0,
            )
        )
        .where(TherapistNoteRevision.note_id.in_(chart_note_ids))
        .scalar_subquery()
    )
    note_count, note_bytes, revision_count, revision_bytes = (
        await session.execute(
            select(
                func.count(distinct(TherapistNote.id)),
                note_bytes_total,
                func.count(TherapistNoteRevision.id),
                revision_bytes_total,
            )
            .outerjoin(TherapistNoteRevision, TherapistNoteRevision.note_id == TherapistNote.id)
            .where(
                TherapistNote.therapist_id == therapist_id,
                TherapistNote.user_id == patient_id,
            )
        )
    ).one()
    if is_new and int(note_count) + int(revision_count) >= MAX_NOTES_PER_PATIENT:
        raise ApiError(
            status_code=413,
            detail=f"note storage quota reached ({MAX_NOTES_PER_PATIENT} notes)",
            code="quota_exceeded",
        )
    if (
        int(note_bytes) - previous_size + incoming + int(revision_bytes)
        > MAX_NOTE_BYTES_PER_PATIENT
    ):
        raise ApiError(
            status_code=413,
            detail="note storage quota reached (total size)",
            code="blob_quota_exceeded",
        )


def _decode_note_blob(value: str) -> bytes:
    blob = _decode_b64(value, "blob")
    if len(blob) < MIN_BLOB_SIZE:
        raise ApiError(
            status_code=422,
            detail=f"blob must be at least {MIN_BLOB_SIZE} bytes",
            code="validation_error",
        )
    return blob


@router.get(
    "/patients/{user_id}/notes",
    response_model=list[NoteOut],
    dependencies=[
        Depends(require_sharing_enabled),
        Depends(make_rate_limiter("therapist-notes-read", "read_rate_limit", "read_rate_window")),
    ],
)
async def list_notes(
    user_id: str,
    response: Response,
    user: User = Depends(require_therapist),
    session: AsyncSession = Depends(get_session),
    offset: int = Query(default=0, ge=0, le=100_000),
    limit: int = Query(default=NOTES_PAGE_SIZE, ge=1, le=NOTES_PAGE_SIZE),
    page_bytes: int | None = Query(default=None, ge=1, le=NOTES_PAGE_BLOB_BYTES),
    expected_revision: str | None = None,
):
    expected = parse_expected_revision(expected_revision)
    # Resolve the chart before waiting for its lock, then release the pooled
    # connection.  Re-check under that lock below: account/consent state may
    # have changed while this request was queued.
    patient_id = await _note_target(session, user, user_id)
    await session.commit()

    # Existing deployed portals use ``len(rows) < limit`` as their end
    # signal.  Byte-truncating every request would make one of those clients
    # silently omit later notes.  A modern client explicitly opts in with
    # page_bytes; legacy requests instead fail loudly if their full requested
    # page would exceed the safe response budget.
    byte_limit = page_bytes if page_bytes is not None else NOTES_PAGE_BLOB_BYTES
    async with _note_chart_guard(session, user, patient_id):
        patient_id = await _note_target(session, user, user_id)
        revision = await _current_notes_revision(session, user.id)
        assert_expected_revision(
            expected,
            revision,
            collection="notes",
            header_name=NOTES_REVISION_HEADER,
        )
        await _audit(session, user, patient_id, "read_notes")
        # Do the first, bounded query without materializing ciphertext.  The
        # previous ``limit + 1`` query fetched up to 101 note blobs before it
        # could paginate; a chart within its 32 MiB storage quota could
        # therefore make one ordinary read allocate and serialize roughly
        # 43 MiB of base64 JSON.  Select ids and sizes first, then fetch only
        # rows the caller can safely receive.
        candidate_rows = (
            await session.execute(
                select(TherapistNote.id, _note_blob_length(session).label("size"))
                .where(
                    TherapistNote.therapist_id == user.id,
                    TherapistNote.user_id == patient_id,
                )
                .order_by(TherapistNote.created_at.asc(), TherapistNote.id.asc())
                # One extra *metadata* row tells the caller whether the
                # count bound has more data without materializing a whole
                # encrypted chart.
                .offset(offset)
                .limit(limit + 1)
            )
        ).all()

        # The extra metadata row is continuation evidence only.  Never let it
        # become a 101st returned row when all blobs happen to fit the byte
        # cap.
        requested_rows = candidate_rows[:limit]
        # Apply the same byte budget and continuation rules as the entry and measure
        # endpoints.
        page = select_byte_page(
            [(str(note_id), int(size or 0)) for note_id, size in requested_rows],
            more_after_request=len(candidate_rows) > limit,
            page_bytes=page_bytes,
            hard_budget=NOTES_PAGE_BLOB_BYTES,
            collection="note",
        )
        selected_ids = [note_id for note_id, _ in page.selected]

        rows: list[TherapistNote] = []
        if selected_ids:
            rows = list(
                (
                    await session.execute(
                        select(TherapistNote)
                        .where(
                            TherapistNote.therapist_id == user.id,
                            TherapistNote.id.in_(selected_ids),
                        )
                        .order_by(TherapistNote.created_at.asc(), TherapistNote.id.asc())
                    )
                )
                .scalars()
                .all()
            )
            # Commit the read receipt after fetching ciphertext. A consistency check can
            # still reject the response.
            await session.commit()
            # Normal writes hold this same chart lock.  A missing/changed row
            # therefore signals a bypassed deployment invariant rather than a
            # reason to return a short page that an old client mistakes for
            # complete history — the shared verifier's canonical 409.
            rows = verify_fetched_page(
                selected_ids,
                rows,
                byte_limit=byte_limit,
                collection="notes",
                header_name=NOTES_REVISION_HEADER,
                revision=revision,
            )
        # Serialize the opaque blob while the chart fence is still held.
        # Returning ORM rows and letting FastAPI/model conversion access
        # ``row.blob`` after this scope would reopen the same mutation window
        # that the metadata/blob consistency check above deliberately closes.
        out = [_note_out(row) for row in rows]
        final_revision = await _current_notes_revision(session, user.id)
        if final_revision != revision:
            raise collection_changed_error("notes", NOTES_REVISION_HEADER, final_revision)
        emit_page_headers(
            response,
            revision=revision,
            header_name=NOTES_REVISION_HEADER,
            has_more=page.has_more,
            rows_returned=len(rows),
            offset=offset,
        )
        # Empty reads also produce a receipt. Commit it here if the ciphertext path did not
        # run.
        await session.commit()
    return out


@router.post(
    "/patients/{user_id}/notes",
    response_model=NoteOut,
    status_code=201,
    dependencies=[
        Depends(require_sharing_enabled),
        Depends(
            make_rate_limiter("therapist-notes-write", "entries_rate_limit", "entries_rate_window")
        ),
    ],
)
async def create_note(
    body: NoteCreateRequest,
    user_id: str,
    user: User = Depends(require_therapist),
    session: AsyncSession = Depends(get_session),
):
    patient_id = await _note_target(session, user, user_id)
    blob = _decode_note_blob(body.blob)
    # Release the database connection before waiting for the chart lock. Resolve the target
    # again under the lock.
    await session.commit()
    async with _note_chart_guard(session, user, patient_id):
        _assert_custody_write(user, body.custody_version)
        patient_id = await _note_target(session, user, user_id)
        existing = (
            (
                await session.execute(
                    select(TherapistNote).where(
                        TherapistNote.therapist_id == user.id,
                        TherapistNote.client_note_id == body.client_note_id,
                    )
                )
            )
            .scalars()
            .first()
        )
        if existing is not None:
            # Accept a retry only for the same patient's ciphertext and pattern anchor.
            if existing.user_id != patient_id:
                raise ApiError(
                    status_code=409,
                    detail="note id already used for another patient",
                    code="conflict",
                )
            changed = bytes(existing.blob) != blob or existing.pattern_pid != body.pattern_pid
            if changed:
                # Route conflicting content through the version-checked edit endpoint.
                raise ApiError(
                    status_code=409,
                    detail="a different note with this client_note_id already exists; "
                    "edit it with PATCH and a base_version",
                    code="version_conflict",
                )
            await _assert_note_quota(
                session,
                user.id,
                patient_id,
                len(blob),
                previous_size=len(bytes(existing.blob)),
                is_new=False,
            )
            row = existing
        else:
            await _assert_note_quota(session, user.id, patient_id, len(blob), is_new=True)
            row = TherapistNote(
                id=new_id(),
                therapist_id=user.id,
                user_id=patient_id,
                client_note_id=body.client_note_id,
                pattern_pid=body.pattern_pid,
                blob=blob,
            )
            session.add(row)
            changed = True
        await _audit(session, user, patient_id, "write_note")
        try:
            if changed:
                # The note and global therapist marker commit together. Note
                # charts use different locks, so this must be a database-side
                # increment rather than ``user.notes_revision += 1``.
                await _increment_notes_revision(session, user)
            await session.commit()
        except IntegrityError as exc:
            await session.rollback()
            if _is_unique_violation(exc):
                # The duplicate is the genuine idempotent-retry/conflict case
                # (the pre-check above is the fast path; the unique index on
                # (therapist, client_note_id) decides races).
                raise ApiError(
                    status_code=409, detail="note already exists", code="conflict"
                ) from exc
            if _is_fk_violation(exc):
                # A concurrent patient deletion can remove the target chart before commit.
                # Report the same result as a missing target.
                raise ApiError(
                    status_code=404, detail="patient not found", code="not_found"
                ) from exc
            raise
        # A concurrent update/delete uses this same chart fence.  Refresh and
        # construct the response before opening it, so a successful write
        # cannot turn into a stale-row error (or serialize changed data) in
        # the small gap after its commit.
        await session.refresh(row)
        response = _note_out(row)
        await session.commit()
    return response


@router.patch(
    "/notes/{note_id}",
    response_model=NoteOut,
    dependencies=[
        Depends(require_sharing_enabled),
        Depends(
            make_rate_limiter("therapist-notes-update", "entries_rate_limit", "entries_rate_window")
        ),
    ],
)
async def update_note(
    body: NoteUpdateRequest,
    note_id: str,
    user: User = Depends(require_therapist),
    session: AsyncSession = Depends(get_session),
):
    row = (
        (
            await session.execute(
                select(TherapistNote)
                .join(User, User.id == TherapistNote.user_id)
                .where(
                    TherapistNote.id == note_id,
                    TherapistNote.therapist_id == user.id,
                    User.is_active.is_(True),
                )
            )
        )
        .scalars()
        .first()
    )
    if row is None:
        raise ApiError(status_code=404, detail="note not found", code="not_found")
    # Require the version the client edited, then compare it under the chart lock.
    if body.base_version is None:
        raise ApiError(
            status_code=400,
            detail="base_version is required (send the note version the edit is based on)",
            code="version_required",
        )
    blob = _decode_note_blob(body.blob)
    # This read establishes the chart key used for serialization; close its
    # transaction before potentially waiting behind another note update.
    patient_id = row.user_id
    await session.commit()
    async with _note_chart_guard(session, user, patient_id):
        _assert_custody_write(user, body.custody_version)
        # Re-fetch under the same chart lock: another request may have
        # deleted the row while this endpoint was waiting to update it.
        row = (
            (
                await session.execute(
                    select(TherapistNote)
                    .join(User, User.id == TherapistNote.user_id)
                    .where(
                        TherapistNote.id == note_id,
                        TherapistNote.therapist_id == user.id,
                        User.is_active.is_(True),
                    )
                    .with_for_update()
                    .execution_options(populate_existing=True)
                )
            )
            .scalars()
            .first()
        )
        if row is None:
            raise ApiError(status_code=404, detail="note not found", code="not_found")
        current_version = row.version if row.version is not None else 1
        if body.base_version != current_version:
            raise ApiError(
                status_code=409,
                detail="note was modified by another device; refetch and retry",
                code="version_conflict",
                headers={"Retry-After": "1"},
            )
        changed = bytes(row.blob) != blob
        if changed:
            # Preserve the superseded ciphertext under its original client note ID so the
            # portal can decrypt the revision.
            session.add(
                TherapistNoteRevision(
                    note_id=row.id,
                    therapist_id=user.id,
                    blob=bytes(row.blob),
                    created_at=utcnow(),
                )
            )
            # Evict the oldest revisions before checking quota. The eviction and edit roll
            # back together if the chart is full.
            await _enforce_note_revision_cap(session, row.id)
        # Include the newly preserved revision in the quota calculation.
        await _assert_note_quota(
            session,
            user.id,
            row.user_id,
            len(blob),
            previous_size=len(bytes(row.blob)),
            is_new=False,
        )
        if changed:
            row.blob = blob
            row.updated_at = utcnow()
            # Item 15: a CHANGING edit advances the optimistic-concurrency
            # version; a byte-identical edit is a no-op retry and keeps it.
            row.version = current_version + 1
        await _audit(session, user, row.user_id, "update_note")
        if changed:
            await _increment_notes_revision(session, user)
        await session.commit()
        # Keep the post-commit refresh and base64 conversion inside the same
        # chart fence as the mutation; delete_note takes this key too.
        await session.refresh(row)
        response = _note_out(row)
        await session.commit()
    return response


@router.put(
    "/notes/rekey",
    status_code=204,
    dependencies=[
        Depends(require_sharing_enabled),
        Depends(make_rate_limiter("therapist-note-rekey", "auth_rate_limit", "auth_rate_window")),
    ],
)
async def rekey_notes(
    request: Request,
    body: NoteRekeyRequest,
    user: User = Depends(require_therapist),
    session: AsyncSession = Depends(get_session),
    x_account_verifier: str | None = Header(default=None),
):
    """Replace a therapist's legacy note and revision ciphertext with equally sized
    ciphertext under the new key. Requires X-Account-Verifier and matching live
    versions. A conflict returns 409. The transaction preserves source bytes,
    advances note and collection versions, and creates no edit revision.
    """
    verifier = x_account_verifier if isinstance(x_account_verifier, str) else None
    if verifier is None:
        raise ApiError(
            status_code=403,
            detail="account verifier required (X-Account-Verifier header)",
            code="forbidden",
        )
    await _require_verifier(user, verifier, request, session)

    if len({item.note_id for item in body.items}) != len(body.items):
        raise ApiError(status_code=422, detail="duplicate note identifier", code="validation_error")
    decoded: list[tuple[TherapistNote, bytes, list[tuple[TherapistNoteRevision, bytes]]]] = []
    # Decode + ownership + length-parity checks FIRST, one transaction;
    # the swaps then run under the therapist-wide notes lock.
    for item in body.items:
        try:
            new_blob = base64.b64decode(item.blob, validate=True)
        except (binascii.Error, ValueError):
            raise ApiError(
                status_code=422, detail="blob must be base64", code="validation_error"
            ) from None
        row = (
            (
                await session.execute(
                    select(TherapistNote)
                    .join(User, User.id == TherapistNote.user_id)
                    .where(
                        TherapistNote.id == item.note_id,
                        TherapistNote.therapist_id == user.id,
                        User.is_active.is_(True),
                    )
                )
            )
            .scalars()
            .first()
        )
        if row is None:
            raise ApiError(status_code=404, detail="note not found", code="not_found")
        if len(new_blob) != len(bytes(row.blob)):
            raise ApiError(
                status_code=422,
                detail="rekey blob length mismatch (the content must be unchanged)",
                code="validation_error",
            )
        if len({item.revision_id for item in item.revision_blobs}) != len(item.revision_blobs):
            raise ApiError(
                status_code=422, detail="duplicate revision identifier", code="validation_error"
            )
        rev_pairs: list[tuple[TherapistNoteRevision, bytes]] = []
        for rev_item in item.revision_blobs:
            try:
                rev_blob = base64.b64decode(rev_item.blob, validate=True)
            except (binascii.Error, ValueError):
                raise ApiError(
                    status_code=422,
                    detail="revision blob must be base64",
                    code="validation_error",
                ) from None
            rev = (
                (
                    await session.execute(
                        select(TherapistNoteRevision).where(
                            TherapistNoteRevision.id == rev_item.revision_id,
                            TherapistNoteRevision.note_id == row.id,
                            TherapistNoteRevision.therapist_id == user.id,
                        )
                    )
                )
                .scalars()
                .first()
            )
            if rev is None:
                raise ApiError(status_code=404, detail="note revision not found", code="not_found")
            if len(rev_blob) != len(bytes(rev.blob)):
                raise ApiError(
                    status_code=422,
                    detail="rekey revision blob length mismatch",
                    code="validation_error",
                )
            rev_pairs.append((rev, rev_blob))
        decoded.append((row, new_blob, rev_pairs))
    await session.commit()  # close the read transaction before the lock

    async with _notes_guard(session, user):
        _assert_custody_write(user, body.custody_version)
        for row, new_blob, rev_pairs in sorted(decoded, key=lambda record: record[0].id):
            fresh = (
                (
                    await session.execute(
                        select(TherapistNote)
                        .join(User, User.id == TherapistNote.user_id)
                        .where(
                            TherapistNote.id == row.id,
                            TherapistNote.therapist_id == user.id,
                            User.is_active.is_(True),
                        )
                        .with_for_update()
                        .execution_options(populate_existing=True)
                    )
                )
                .scalars()
                .first()
            )
            if fresh is None:
                raise ApiError(status_code=404, detail="note not found", code="not_found")
            current_version = fresh.version if fresh.version is not None else 1
            # The client re-sealed from the version it read; a mismatch is a
            # concurrent EDIT — the rekey must not paper over it.
            expected = next(item.base_version for item in body.items if item.note_id == fresh.id)
            if expected != current_version:
                raise ApiError(
                    status_code=409,
                    detail="note was modified by another device; refetch and retry",
                    code="version_conflict",
                    headers={"Retry-After": "1"},
                )
            actual_revisions = list(
                (
                    await session.scalars(
                        select(TherapistNoteRevision)
                        .where(
                            TherapistNoteRevision.note_id == fresh.id,
                            TherapistNoteRevision.therapist_id == user.id,
                        )
                        .execution_options(populate_existing=True)
                    )
                ).all()
            )
            if {rev.id for rev in actual_revisions} != {rev.id for rev, _blob in rev_pairs}:
                raise ApiError(
                    status_code=409,
                    detail="revision history changed or incomplete; refetch",
                    code="version_conflict",
                )
            if len(new_blob) != len(bytes(fresh.blob)):
                raise ApiError(
                    status_code=409, detail="note changed; refetch", code="version_conflict"
                )
            replacements = {rev.id: blob for rev, blob in rev_pairs}
            if any(len(replacements[rev.id]) != len(bytes(rev.blob)) for rev in actual_revisions):
                raise ApiError(
                    status_code=409, detail="revision changed; refetch", code="version_conflict"
                )
            if not user.wrap_pub_key or body.expected_wrap_pub_key != user.wrap_pub_key:
                raise ApiError(
                    status_code=409,
                    detail="confirm the current migration key",
                    code="version_conflict",
                )
            if fresh.migration_key_id is not None:
                raise ApiError(
                    status_code=409,
                    detail="note migration already recorded",
                    code="version_conflict",
                )
            # Keep one immutable source representation for the legacy-to-identity transition.
            await _assert_note_quota(
                session,
                user.id,
                fresh.user_id,
                len(new_blob) + sum(len(blob) for _, blob in rev_pairs),
                is_new=False,
            )
            fresh.migration_source_blob = fresh.blob
            fresh.migration_key_id = hashlib.sha256(
                sharing.validate_public_key_b64(user.wrap_pub_key)
            ).hexdigest()
            fresh.blob = new_blob
            fresh.version = current_version + 1
            for revision in actual_revisions:
                revision.migrated_blob = replacements[revision.id]
        await _increment_notes_revision(session, user)
        for patient_id in sorted({note.user_id for note, _, _ in decoded}):
            await _audit(session, user, patient_id, "rekey_notes")
        await session.commit()
    return None


@router.get(
    "/notes/{note_id}/revisions",
    response_model=list[NoteRevisionOut],
    dependencies=[
        Depends(require_sharing_enabled),
        Depends(
            make_rate_limiter("therapist-note-revisions", "read_rate_limit", "read_rate_window")
        ),
    ],
)
async def read_note_revisions(
    note_id: str,
    response: Response,
    user: User = Depends(require_therapist),
    session: AsyncSession = Depends(get_session),
    offset: int = Query(default=0, ge=0, le=100_000),
    limit: int = Query(default=50, ge=1, le=200),
    page_bytes: int | None = Query(default=None, ge=1, le=NOTES_PAGE_BLOB_BYTES),
    expected_revision: str | None = None,
    original: bool = False,
):
    """Return superseded ciphertext for this therapist's note, newest first, using the
    live note's authenticated data. Use page_bytes and X-Next-Offset for bounded
    pages. Oversized non-paginated requests return 413. Pass X-Notes-Revision as
    expected_revision to detect changes between pages. The read is audit-logged.
    """
    expected = parse_expected_revision(expected_revision)
    patient_id = await session.scalar(
        select(TherapistNote.user_id).where(
            TherapistNote.id == note_id, TherapistNote.therapist_id == user.id
        )
    )
    if patient_id is None:
        raise ApiError(status_code=404, detail="note not found", code="not_found")
    # Only chart identity was inspected. Release the connection before
    # waiting; the live, ownership-scoped row is fetched inside both fences.
    await session.commit()
    # History is part of the same private chart as live notes. Re-authorize
    # inside their fence and hold it through ciphertext serialization.
    async with _note_chart_guard(session, user, patient_id):
        row = (
            (
                await session.execute(
                    select(TherapistNote)
                    .join(User, User.id == TherapistNote.user_id)
                    .where(
                        TherapistNote.id == note_id,
                        TherapistNote.therapist_id == user.id,
                        User.is_active.is_(True),
                    )
                    .with_for_update()
                )
            )
            .scalars()
            .first()
        )
        if row is None:
            raise ApiError(status_code=404, detail="note not found", code="not_found")
        revision = await _current_notes_revision(session, user.id)
        assert_expected_revision(
            expected,
            revision,
            collection="note revisions",
            header_name=NOTES_REVISION_HEADER,
        )
        await _audit(session, user, row.user_id, "read_note_revisions")
        candidate_rows = (
            await session.execute(
                select(
                    TherapistNoteRevision.id,
                    _revision_blob_length(session).label("size"),
                )
                .where(
                    TherapistNoteRevision.note_id == note_id,
                    TherapistNoteRevision.therapist_id == user.id,
                )
                .order_by(TherapistNoteRevision.created_at.desc(), TherapistNoteRevision.id.desc())
                .offset(offset)
                .limit(limit + 1)
            )
        ).all()
        page = select_byte_page(
            [(str(rev_id), int(size or 0)) for rev_id, size in candidate_rows[:limit]],
            more_after_request=len(candidate_rows) > limit,
            page_bytes=page_bytes,
            hard_budget=NOTES_PAGE_BLOB_BYTES,
            collection="note revision",
        )
        selected_ids = [rev_id for rev_id, _ in page.selected]
        fetched = (
            (
                await session.execute(
                    select(TherapistNoteRevision)
                    .options(undefer(TherapistNoteRevision.migrated_blob))
                    .where(
                        TherapistNoteRevision.id.in_(selected_ids),
                        TherapistNoteRevision.therapist_id == user.id,
                    )
                )
            )
            .scalars()
            .all()
            if selected_ids
            else []
        )
        if fetched:
            # Fetching private history is an access fact even if a later
            # consistency check refuses the response.
            await session.commit()
        revisions = verify_fetched_page(
            selected_ids,
            fetched,
            byte_limit=page_bytes if page_bytes is not None else NOTES_PAGE_BLOB_BYTES,
            collection="note revisions",
            header_name=NOTES_REVISION_HEADER,
            revision=revision,
        )
        result = [
            NoteRevisionOut(
                id=rev.id,
                representation="migrated"
                if rev.migrated_blob is not None and not original
                else "original",
                blob=base64.b64encode(
                    rev.blob if original else rev.migrated_blob or rev.blob
                ).decode("ascii"),
                created_at=rev.created_at,
            )
            for rev in revisions
        ]
        final_revision = await _current_notes_revision(session, user.id)
        if final_revision != revision:
            raise collection_changed_error("note revisions", NOTES_REVISION_HEADER, final_revision)
        emit_page_headers(
            response,
            revision=revision,
            header_name=NOTES_REVISION_HEADER,
            has_more=page.has_more,
            rows_returned=len(result),
            offset=offset,
        )
        await session.commit()
        return result


@router.delete(
    "/notes/{note_id}",
    status_code=204,
    dependencies=[
        Depends(require_sharing_enabled),
        Depends(make_rate_limiter("therapist-notes-delete", "read_rate_limit", "read_rate_window")),
    ],
)
async def delete_note(
    note_id: str,
    response: Response,
    user: User = Depends(require_therapist),
    session: AsyncSession = Depends(get_session),
):
    # Read the chart identity first, then release the short read transaction
    # before waiting. Update/delete for one therapist+patient must use the
    # same serialization key; otherwise a delete can race an updater between
    # its locked re-fetch and commit and turn a normal stale row into a 500.
    row = (
        (
            await session.execute(
                select(TherapistNote)
                .join(User, User.id == TherapistNote.user_id)
                .where(
                    TherapistNote.id == note_id,
                    TherapistNote.therapist_id == user.id,
                    User.is_active.is_(True),
                )
            )
        )
        .scalars()
        .first()
    )
    if row is None:
        raise ApiError(status_code=404, detail="note not found", code="not_found")
    patient_id = row.user_id
    await session.commit()
    async with _note_chart_guard(session, user, patient_id):
        # The row may have been removed while this delete waited behind an
        # update/delete already holding the same chart lock.
        row = (
            (
                await session.execute(
                    select(TherapistNote)
                    .join(User, User.id == TherapistNote.user_id)
                    .where(
                        TherapistNote.id == note_id,
                        TherapistNote.therapist_id == user.id,
                        User.is_active.is_(True),
                    )
                    .with_for_update()
                    .execution_options(populate_existing=True)
                )
            )
            .scalars()
            .first()
        )
        if row is None:
            raise ApiError(status_code=404, detail="note not found", code="not_found")
        patient_id = row.user_id
        await session.delete(row)
        await _audit(session, user, patient_id, "delete_note")
        new_revision = await _increment_notes_revision(session, user)
        # Return the new collection revision with the deletion so clients can resume paged
        # sync.
        response.headers[NOTES_REVISION_HEADER] = str(new_revision)
        await session.commit()


from ._custody import router as custody_router  # noqa: E402

router.include_router(custody_router)
