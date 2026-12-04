"""Patient-side sharing: pairing lookup, consent grant/list/revoke.

The sharing model is zero-knowledge end to end:

  * The therapist's portal shows a short-lived pairing code.
  * The patient types it; lookup answers with the therapist's display name
    and P-256 public wrap key WITHOUT burning the code (the patient sees
    exactly who they are about to share with before deciding).
  * On confirm, the app wraps its data key to that public key
    (ECDH + HKDF + AES-GCM — see security/sharing.py) and the grant call
    burns the code and stores the wrap. The verifier (password proof) is
    required: a stolen bearer token must not be able to hand a journal to
    a third party, exactly like account deletion.
  * Revoke clears the wrapped key. The server cannot claw back bytes a
    browser already decrypted — the disclosure copy says so plainly — but
    every read path dies with the consent.

Enumeration posture: pairing lookup and grant answer 404 for any unknown,
expired, or consumed code — indistinguishable — and share the auth rate
bucket, so code guessing is throttled with credential guessing.
"""

from __future__ import annotations

import base64
import binascii

from fastapi import APIRouter, Depends, Header, Query, Request, Response
from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.exc import ObjectDeletedError, StaleDataError

from ..cache import make_rate_limiter
from ..db import rowcount as db_rowcount
from ..deps import (
    ApiError,
    ensure_no_rekey,
    get_session,
    require_regular_user,
    require_sharing_enabled,
)
from ..locks import (
    sharing_locks,
    sharing_patient_lock_key,
    sharing_therapist_lock_key,
)
from ..models import (
    ROLE_THERAPIST,
    Consent,
    ConsentEvent,
    PairingCode,
    User,
    utcnow,
)
from ..schemas import (
    ConsentGrantRequest,
    ConsentOut,
    ConsentRewrapRequest,
    PairingLookupRequest,
    PairingLookupResponse,
    ShareVoiceRequest,
)
from ..security import sharing
from ..security.crypto import MIN_BLOB_SIZE
from ._audit import append_access_log
from ._paging import (
    assert_expected_revision,
    collection_changed_error,
    emit_page_headers,
    parse_expected_revision,
)
from ._sharing_state import (
    CONSENTS_REVISION_HEADER,
    MAX_RETAINED_RELATIONSHIPS_PER_ACCOUNT,
    add_consent_event,
    advance_sharing_revisions,
)
from .account import _require_step_up_or_verifier

router = APIRouter(
    prefix="/consents",
    tags=["consents"],
    dependencies=[Depends(require_sharing_enabled)],
)

# Version of the sharing disclosure copy the mobile app shows before a
# grant (Art. 7 record parity with the LLM consent flow).
#
# v3: the copy explicitly names the broadened measure and voice-metadata
# scope. Every older grant must be re-consented before measure access.
# v2 (2026-09-20 audit fix H-14) first named PHQ-9 alongside journal
# entries, patterns/insights, and caseload summaries. v1 copy said only "every entry
# and pattern", which understated the record against Art. 7 once the MBC
# module (2026-09-19) made measures readable under the same consent.
#
# Legacy handling: older grants remain ACTIVE for entries/insights/notes —
# refusing them would break live therapeutic shares the patient did agree
# to — but they do NOT cover measures; the therapist measures read
# (therapist.py) answers 409 disclosure_outdated for them so the patient
# can re-consent under the honest copy first. The grant endpoint below
# still refuses any client that presents a version other than the current
# one (the server, not a mutable client build, is authoritative about
# which disclosure was current).
SHARING_DISCLOSURE_VERSION = "v3"

# The wrap of a 32-byte data key is 12 + 32 + 16 = 60 bytes; a little
# headroom for format evolution, still far below anything worth storing.
MAX_WRAPPED_KEY_BYTES = 256

# Consent metadata is deliberately available as a complete list to the
# current mobile and portal clients.  Bound both sides of the relationship so
# a compromised account cannot manufacture an unbounded list/DB scan, while a
# normal clinician still has room for a practical caseload.  Revoked rows are
# included in the RETAINED LIST: they carry disclosure history and
# therapist-note continuity. The CAPS below count ACTIVE grants only
# (2026-09-21 audit B-5; round 2 F-9 extended the rule to the LIST cap):
# revoked rows impose no ongoing load, and an all-rows cap locked a patient
# out of sharing forever after 100 grant/revoke cycles with ONE therapist.
MAX_CONSENTS_PER_PATIENT = 100
MAX_PATIENTS_PER_THERAPIST = 100
_b64_error = (binascii.Error, ValueError)


def _decode_b64(value: str, what: str) -> bytes:
    try:
        return base64.b64decode(value, validate=True)
    except _b64_error:
        raise ApiError(
            status_code=422, detail=f"{what} must be base64", code="validation_error"
        ) from None


async def _live_code(session: AsyncSession, code: str, secret: str) -> PairingCode | None:
    """The unconsumed, unexpired pairing-code row for this code, or None.
    Lookup and grant share this: both must treat unknown/expired/consumed
    identically."""
    digest = sharing.pairing_code_digest(code, secret)
    row = (
        (
            await session.execute(
                select(PairingCode)
                .where(PairingCode.code_hash == digest, PairingCode.consumed_at.is_(None))
                .order_by(PairingCode.expires_at.desc())
                .limit(1)
                # A grant can first inspect a code, wait for a sharing lock,
                # then inspect it again. Never let the identity map turn the
                # second check into a stale consumed/expired row.
                .execution_options(populate_existing=True)
            )
        )
        .scalars()
        .first()
    )
    if row is None or row.expires_at <= utcnow():
        return None
    return row


async def _therapist_for_code(session: AsyncSession, code_row: PairingCode) -> User | None:
    """The live therapist account behind a pairing code. A deactivated or
    degraded therapist row answers None (404) — an expired code from a
    closed account must not route a grant at a dead target."""
    therapist = await session.get(User, code_row.therapist_id, populate_existing=True)
    if (
        therapist is None
        or not therapist.is_active
        or therapist.role != ROLE_THERAPIST
        or not therapist.wrap_pub_key
        or code_row.recipient_key != therapist.wrap_pub_key
    ):
        return None
    return therapist


@router.post(
    "/pairing/lookup",
    response_model=PairingLookupResponse,
    dependencies=[
        Depends(make_rate_limiter("pairing-lookup", "auth_rate_limit", "auth_rate_window"))
    ],
)
async def lookup_pairing(
    body: PairingLookupRequest,
    request: Request,
    user: User = Depends(require_regular_user),
    session: AsyncSession = Depends(get_session),
):
    code = sharing.normalize_pairing_code(body.code)
    code_row = await _live_code(session, code, request.app.state.settings.pairing_secret)
    if code_row is None:
        raise ApiError(status_code=404, detail="pairing code not found", code="not_found")
    therapist = await _therapist_for_code(session, code_row)
    if therapist is None:
        raise ApiError(status_code=404, detail="pairing code not found", code="not_found")
    # SAS out-of-band verification (2026-09-26): computed SERVER-side here
    # because this request holds every input at once — the code the patient
    # just typed (the HMAC key), the wrap-key DER the server is about to
    # hand out, and the authenticated patient id. The therapist's portal
    # derives the identical string for the same live pairing session
    # (GET /therapist/pairing/sas); the two humans compare it (and the key
    # fingerprint) out of band before the grant is confirmed, so a
    # malicious server that substituted its own wrap key changes both
    # values and the mismatch is HUMAN-visible.
    try:
        wrap_pub_der = sharing.validate_public_key_b64(therapist.wrap_pub_key or "")
    except sharing.SharingError:
        # A damaged or legacy stored key is an unavailable pairing target,
        # just like a missing key. Never send a malformed key to the patient.
        raise ApiError(status_code=404, detail="pairing code not found", code="not_found") from None
    return PairingLookupResponse(
        therapist_id=therapist.id,
        display_name=therapist.display_name or therapist.username,
        wrap_pub_key=therapist.wrap_pub_key or "",
        sas=sharing.pairing_sas(code, wrap_pub_der, user.id),
        wrap_key_fingerprint=sharing.wrap_key_fingerprint(wrap_pub_der),
    )


def _consent_out(consent: Consent, therapist: User) -> ConsentOut:
    return ConsentOut(
        id=consent.id,
        therapist_id=therapist.id,
        display_name=therapist.display_name or therapist.username,
        username=therapist.username,
        status=consent.status,
        granted_at=consent.granted_at,
        revoked_at=consent.revoked_at,
        # Rotation flow (2026-09-20): the therapist's public wrap key rides
        # the list so a client that just rekeyed its data key can re-wrap it
        # to the same therapist without a new pairing round-trip.
        therapist_wrap_pub_key=therapist.wrap_pub_key,
        # VOICE_PLAN (2026-09-29): the voice-sharing grant rides the same
        # listing so the Share screen renders the toggle's true state.
        share_voice=bool(consent.share_voice),
    )


async def _list_consents_page(
    response: Response,
    user: User,
    session: AsyncSession,
    limit: int,
    offset: int,
    expected_revision: str | None,
):
    expected = parse_expected_revision(expected_revision)
    revision = int(
        await session.scalar(select(User.consents_revision).where(User.id == user.id)) or 0
    )
    assert_expected_revision(
        expected,
        revision,
        collection="consents",
        header_name=CONSENTS_REVISION_HEADER,
    )
    # Logical therapist retirement is immediate, while its consent rows may
    # still be waiting for a bounded purge page. The purge advances this
    # patient's revision in the same transaction that removes each page; in
    # the interim, refuse a shifting continuation rather than exposing the
    # scrubbed account or silently changing page cardinality.
    inactive_relationship = await session.scalar(
        select(Consent.id)
        .join(User, Consent.therapist_id == User.id)
        .where(Consent.user_id == user.id, User.is_active.is_(False))
        .limit(1)
    )
    if inactive_relationship is not None:
        raise collection_changed_error("consents", CONSENTS_REVISION_HEADER, revision)
    # Active grants retain the original service cap.  Lifetime relationship
    # history has a separate hard ceiling and is returned page-by-page.
    active_count = int(
        (
            await session.execute(
                select(func.count(Consent.id))
                .join(User, Consent.therapist_id == User.id)
                .where(
                    Consent.user_id == user.id,
                    Consent.status == "active",
                    User.is_active.is_(True),
                )
            )
        ).scalar_one()
    )
    # An imported or manually-created legacy account beyond the durable cap
    # gets a loud error rather than a truncated list a mobile client would
    # mistake for complete sharing state.
    if active_count > MAX_CONSENTS_PER_PATIENT:
        raise ApiError(
            status_code=413,
            detail="sharing history exceeds the supported list size",
            code="payload_too_large",
        )
    retained_count = int(
        await session.scalar(
            select(func.count(Consent.id))
            .join(User, Consent.therapist_id == User.id)
            .where(Consent.user_id == user.id, User.is_active.is_(True))
        )
        or 0
    )
    if retained_count > MAX_RETAINED_RELATIONSHIPS_PER_ACCOUNT:
        raise ApiError(
            status_code=413,
            detail="retained sharing history exceeds the supported list size",
            code="payload_too_large",
        )
    # Retained history is paged; the revision fence prevents concurrent
    # revoke/re-grant mutations from silently shifting offset pages.
    rows = (
        await session.execute(
            select(Consent, User)
            .join(User, Consent.therapist_id == User.id)
            .where(Consent.user_id == user.id, User.is_active.is_(True))
            .order_by(Consent.granted_at.desc(), Consent.id.desc())
            .offset(offset)
            .limit(limit + 1)
        )
    ).all()
    has_more = len(rows) > limit
    if has_more:
        rows = rows[:limit]
    # One statement is the final revision+liveness fence. Keeping both
    # observations in a single database snapshot prevents a purge from
    # landing between two separate final probes. No awaits occur after it,
    # so a successful response linearizes at this statement.
    final_revision_subquery = (
        select(User.consents_revision).where(User.id == user.id).scalar_subquery()
    )
    inactive_relationship_subquery = (
        select(Consent.id)
        .join(User, Consent.therapist_id == User.id)
        .where(Consent.user_id == user.id, User.is_active.is_(False))
        .limit(1)
        .scalar_subquery()
    )
    final_revision_value, inactive_relationship = (
        await session.execute(select(final_revision_subquery, inactive_relationship_subquery))
    ).one()
    final_revision = int(final_revision_value or 0)
    if final_revision != revision or inactive_relationship is not None:
        raise collection_changed_error("consents", CONSENTS_REVISION_HEADER, final_revision)
    emit_page_headers(
        response,
        revision=revision,
        header_name=CONSENTS_REVISION_HEADER,
        has_more=has_more,
        rows_returned=len(rows),
        offset=offset,
    )
    return [_consent_out(consent, therapist) for consent, therapist in rows]


@router.get(
    "",
    response_model=list[ConsentOut],
    dependencies=[
        Depends(make_rate_limiter("consents-read", "read_rate_limit", "read_rate_window"))
    ],
)
async def list_consents(
    response: Response,
    user: User = Depends(require_regular_user),
    session: AsyncSession = Depends(get_session),
    limit: int = Query(default=100, ge=1, le=200),
    offset: int = Query(default=0, ge=0, le=MAX_RETAINED_RELATIONSHIPS_PER_ACCOUNT),
    expected_revision: str | None = Query(default=None),
):
    # A request admitted before account retirement can otherwise queue and
    # enumerate still-pending relationship rows after deletion has returned.
    # Hold the same patient fence as deletion for the complete bounded page,
    # and re-authorize only after acquiring it.
    expected_epoch = user.token_epoch
    async with sharing_locks.hold(sharing_patient_lock_key(user.id)):
        fresh_user = await session.get(User, user.id, populate_existing=True)
        if (
            fresh_user is None
            or not fresh_user.is_active
            or fresh_user.token_epoch != expected_epoch
        ):
            raise ApiError(status_code=401, detail="invalid token", code="unauthorized")
        return await _list_consents_page(
            response,
            fresh_user,
            session,
            limit,
            offset,
            expected_revision,
        )


@router.post(
    "",
    response_model=ConsentOut,
    status_code=201,
    dependencies=[
        Depends(make_rate_limiter("consents-grant", "auth_rate_limit", "auth_rate_window"))
    ],
)
async def grant_consent(
    body: ConsentGrantRequest,
    request: Request,
    user: User = Depends(require_regular_user),
    session: AsyncSession = Depends(get_session),
    x_account_verifier: str | None = Header(default=None),
    x_step_up_proof: str | None = Header(default=None),
):
    # The grant widens who can read the journal — password proof required,
    # header transport preferred (same contract as DELETE /account).
    # The server, not a mutable client build, is authoritative about which
    # disclosure was current. Storing an arbitrary caller-provided string
    # made the Art. 7 record unable to prove what the patient saw.
    if body.disclosure != SHARING_DISCLOSURE_VERSION:
        raise ApiError(
            status_code=409,
            detail="sharing disclosure is outdated; refresh and review it again",
            code="disclosure_outdated",
        )
    verifier = x_account_verifier if isinstance(x_account_verifier, str) else None
    # M-B1 (2026-09-26): the token's epoch at auth time — the grant fence
    # below re-reads the account and refuses a session retired by a
    # concurrent logout/credential rotation (the M-2 pattern), and the
    # verifier proof itself runs against the freshly re-read row.
    expected_epoch = user.token_epoch
    await _require_step_up_or_verifier(
        user,
        action="sharing_grant",
        proof=x_step_up_proof,
        verifier=verifier,
        request=request,
        session=session,
    )

    try:
        sharing.validate_public_key_b64(body.ephemeral_pub)
    except sharing.SharingError:
        raise ApiError(
            status_code=422,
            detail="ephemeral_pub must be a P-256 SPKI key",
            code="validation_error",
        ) from None
    wrapped = _decode_b64(body.wrapped_key, "wrapped_key")
    if not MIN_BLOB_SIZE <= len(wrapped) <= MAX_WRAPPED_KEY_BYTES:
        raise ApiError(
            status_code=422,
            detail=f"wrapped_key must be {MIN_BLOB_SIZE}-{MAX_WRAPPED_KEY_BYTES} bytes",
            code="validation_error",
        )

    code = sharing.normalize_pairing_code(body.code)
    code_row = await _live_code(session, code, request.app.state.settings.pairing_secret)
    if code_row is None:
        raise ApiError(status_code=404, detail="pairing code not found", code="not_found")
    therapist = await _therapist_for_code(session, code_row)
    if therapist is None:
        raise ApiError(status_code=404, detail="pairing code not found", code="not_found")
    therapist_id = therapist.id
    # Do not hold a pooled database connection while queued behind a sharing
    # fence. The row is re-read below while both relevant locks are held.
    await session.commit()

    # A grant can race a revocation or either account deletion. The fixed
    # therapist->patient order is shared with therapist reads/listing; once
    # entered, all state that authorizes this new share is freshly read.
    async with sharing_locks.hold(sharing_therapist_lock_key(therapist_id)):
        async with sharing_locks.hold(sharing_patient_lock_key(user.id)):
            code_row = await _live_code(session, code, request.app.state.settings.pairing_secret)
            if code_row is None:
                raise ApiError(status_code=404, detail="pairing code not found", code="not_found")
            therapist = await _therapist_for_code(session, code_row)
            # A pruned, very old code could theoretically be re-issued after
            # the preflight query. Refuse rather than use the wrong therapist
            # lock for that new row; the flat 404 keeps code enumeration safe.
            if therapist is None or therapist.id != therapist_id:
                raise ApiError(status_code=404, detail="pairing code not found", code="not_found")
            # Process-local sharing locks preserve ordering inside one worker;
            # these database row locks are the cross-worker authority for
            # both lifetime and active relationship caps.  Sort ids so two
            # grants involving the same accounts cannot deadlock by choosing
            # opposite lock order.
            locked_users = (
                (
                    await session.execute(
                        select(User)
                        .where(User.id.in_(sorted((user.id, therapist_id))))
                        .order_by(User.id)
                        .with_for_update()
                        .execution_options(populate_existing=True)
                    )
                )
                .scalars()
                .all()
            )
            locked_by_id = {row.id: row for row in locked_users}
            fresh_user = locked_by_id.get(user.id)
            therapist = locked_by_id.get(therapist_id)
            if fresh_user is None or not fresh_user.is_active:
                raise ApiError(status_code=404, detail="account not found", code="not_found")
            if therapist is None or not therapist.is_active or therapist.role != ROLE_THERAPIST:
                raise ApiError(status_code=404, detail="pairing code not found", code="not_found")
            if fresh_user.token_epoch != expected_epoch:
                # M-B1 (2026-09-26): a logout/rotation committed while this
                # grant was queued behind the sharing fences — the bearer
                # (and its verifier proof) predate the epoch bump and must
                # not widen disclosure. 401 per the M-2 pattern.
                raise ApiError(status_code=401, detail="invalid token", code="unauthorized")
            await ensure_no_rekey(session, user.id)

            existing = (
                (
                    await session.execute(
                        select(Consent)
                        .where(
                            Consent.user_id == fresh_user.id,
                            Consent.therapist_id == therapist.id,
                        )
                        .execution_options(populate_existing=True)
                    )
                )
                .scalars()
                .first()
            )
            if existing is None:
                patient_history_count = int(
                    await session.scalar(
                        select(func.count(Consent.id)).where(Consent.user_id == fresh_user.id)
                    )
                    or 0
                )
                therapist_history_count = int(
                    await session.scalar(
                        select(func.count(Consent.id)).where(Consent.therapist_id == therapist.id)
                    )
                    or 0
                )
                if (
                    patient_history_count >= MAX_RETAINED_RELATIONSHIPS_PER_ACCOUNT
                    or therapist_history_count >= MAX_RETAINED_RELATIONSHIPS_PER_ACCOUNT
                ):
                    raise ApiError(
                        status_code=413,
                        detail="retained sharing history has reached the supported limit",
                        code="payload_too_large",
                    )
            # These counts are inside the therapist->patient lock order,
            # so concurrent standard grants cannot race past either cap.
            # Check before consuming the single-use code: after revoking
            # an old relationship, the patient can retry the same still-
            # live code rather than asking the clinician for a new one.
            # ACTIVE only (2026-09-21 audit B-5) — revoked history must
            # not consume grant capacity. Revivals count too (2026-09-22
            # audit round 3): re-activating a revoked row adds a live
            # grant exactly like a new one and must not slip past either
            # cap; only a re-grant of an ALREADY-active row (a wrap
            # refresh) adds nothing and skips the checks.
            if existing is None or existing.status != "active":
                patient_count = int(
                    (
                        await session.execute(
                            select(func.count(Consent.id)).where(
                                Consent.user_id == fresh_user.id,
                                Consent.status == "active",
                            )
                        )
                    ).scalar_one()
                )
                if patient_count >= MAX_CONSENTS_PER_PATIENT:
                    raise ApiError(
                        status_code=413,
                        detail="sharing history has reached the supported limit",
                        code="payload_too_large",
                    )
                therapist_count = int(
                    (
                        await session.execute(
                            select(func.count(Consent.id)).where(
                                Consent.therapist_id == therapist.id,
                                Consent.status == "active",
                            )
                        )
                    ).scalar_one()
                )
                if therapist_count >= MAX_PATIENTS_PER_THERAPIST:
                    raise ApiError(
                        status_code=413,
                        detail="therapist caseload has reached the supported limit",
                        code="payload_too_large",
                    )

            # Burn the code atomically (2026-09-17 audit): the SELECT above
            # is a fast-path pre-check only — two concurrent grants of the
            # same code both see consumed_at IS NULL there. The conditional
            # UPDATE is the authority: exactly one redeemer's WHERE matches,
            # the loser gets the same 404 as an unknown code. Single
            # transaction with the grant below = both or neither.
            now = utcnow()
            claim = await session.execute(
                update(PairingCode)
                .where(
                    PairingCode.id == code_row.id,
                    PairingCode.recipient_key == therapist.wrap_pub_key,
                    PairingCode.consumed_at.is_(None),
                    PairingCode.expires_at > now,
                )
                .values(consumed_at=now)
            )
            if db_rowcount(claim) == 0:
                raise ApiError(status_code=404, detail="pairing code not found", code="not_found")
            if existing is not None:
                # Re-grant (after revoke, or to refresh the wrap): same pair,
                # same row — the therapist's note history survives.
                existing.status = "active"
                existing.granted_at = now
                existing.revoked_at = None
                # Voice access is an additional, explicit patient choice.
                # Never carry that narrower grant across either a revival
                # or a key-wrap refresh: the patient must enable it again
                # after reviewing the current voice disclosure.
                existing.share_voice = False
                existing.ephemeral_pub = body.ephemeral_pub
                existing.wrapped_key = wrapped
                existing.disclosure = SHARING_DISCLOSURE_VERSION
                consent = existing
            else:
                consent = Consent(
                    user_id=fresh_user.id,
                    therapist_id=therapist.id,
                    status="active",
                    granted_at=now,
                    ephemeral_pub=body.ephemeral_pub,
                    wrapped_key=wrapped,
                    disclosure=SHARING_DISCLOSURE_VERSION,
                )
                session.add(consent)
                # Flush only assigns the opaque id; it remains in the same
                # transaction as the grant, pairing-code burn and audit row.
                await session.flush()
            await add_consent_event(
                session,
                ConsentEvent(
                    user_id=fresh_user.id,
                    kind="sharing",
                    action="granted",
                    disclosure=SHARING_DISCLOSURE_VERSION,
                    consent_id=consent.id,
                    share_voice=bool(consent.share_voice),
                    occurred_at=now,
                ),
                permission_increasing=True,
            )
            await advance_sharing_revisions(
                session,
                patient_ids=[fresh_user.id],
                therapist_ids=[therapist.id],
            )
            await append_access_log(
                session,
                actor_id=fresh_user.id,
                actor_role=fresh_user.role,
                user_id=fresh_user.id,
                action="grant",
            )
            try:
                await session.commit()
            except IntegrityError as exc:
                await session.rollback()
                # 2026-09-28 deep audit: only the pair-unique violation is
                # a 409 (two tabs, same code redeemed twice concurrently —
                # the code row was selected FOR-burn by both). An FK
                # failure (parent account vanished mid-grant) must answer
                # 404 like the entries/measures/notes paths, not masquerade
                # as a conflict. Same split the sibling modules enforce.
                orig = getattr(exc, "orig", None)
                sqlstate: str | None = getattr(orig, "pgcode", None) or getattr(
                    orig, "sqlstate", None
                )
                if sqlstate == "23503":
                    # FK failure: the parent account vanished mid-grant.
                    raise ApiError(
                        status_code=404, detail="account not found", code="not_found"
                    ) from exc
                # The pair-unique violation — and anything unclassifiable
                # (a driver without SQLSTATE) — stays the retryable 409 the
                # "never a 500" pin guards; only an EXPLICIT FK code is a 404.
                raise ApiError(
                    status_code=409, detail="consent already being granted", code="conflict"
                ) from exc
            await session.refresh(consent)
            response = _consent_out(consent, therapist)
    return response


@router.put(
    "/{consent_id}/rewrap",
    response_model=ConsentOut,
    dependencies=[
        Depends(make_rate_limiter("consents-rewrap", "auth_rate_limit", "auth_rate_window"))
    ],
)
async def rewrap_consent(
    body: ConsentRewrapRequest,
    consent_id: str,
    request: Request,
    user: User = Depends(require_regular_user),
    session: AsyncSession = Depends(get_session),
    x_account_verifier: str | None = Header(default=None),
    x_step_up_proof: str | None = Header(default=None),
):
    """Re-wrap the data key of an ACTIVE grant after a key rotation.

    The wrapped_key stored on a consent opens ONE data-key generation. After
    POST /processing/rekey the old wrap is dead ciphertext; this endpoint
    swaps in the client's fresh wrap of the NEW key to the SAME therapist,
    under the same password re-auth as the grant itself (a stolen bearer
    must not be able to substitute key material inside a live share) and
    the same key-shape validation.
    """
    verifier = x_account_verifier if isinstance(x_account_verifier, str) else None
    # M-B1 (2026-09-26): epoch captured at entry; enforced inside the
    # patient fence below (the M-2 pattern — see grant_consent).
    expected_epoch = user.token_epoch
    await _require_step_up_or_verifier(
        user,
        action="sharing_rewrap",
        proof=x_step_up_proof,
        verifier=verifier,
        request=request,
        session=session,
    )
    try:
        sharing.validate_public_key_b64(body.ephemeral_pub)
    except sharing.SharingError:
        raise ApiError(
            status_code=422,
            detail="ephemeral_pub must be a P-256 SPKI key",
            code="validation_error",
        ) from None
    wrapped = _decode_b64(body.wrapped_key, "wrapped_key")
    if not MIN_BLOB_SIZE <= len(wrapped) <= MAX_WRAPPED_KEY_BYTES:
        raise ApiError(
            status_code=422,
            detail=f"wrapped_key must be {MIN_BLOB_SIZE}-{MAX_WRAPPED_KEY_BYTES} bytes",
            code="validation_error",
        )

    async with sharing_locks.hold(sharing_patient_lock_key(user.id)):
        fresh_user = await session.get(User, user.id, populate_existing=True)
        if fresh_user is None or not fresh_user.is_active:
            raise ApiError(status_code=404, detail="account not found", code="not_found")
        if fresh_user.token_epoch != expected_epoch:
            # M-B1 (2026-09-26): pre-rotation bearer+verifier must not swap
            # key material inside a live share.
            raise ApiError(status_code=401, detail="invalid token", code="unauthorized")
        await ensure_no_rekey(session, user.id)
        row = (
            await session.execute(
                select(Consent, User)
                .join(User, Consent.therapist_id == User.id)
                .where(
                    Consent.id == consent_id,
                    Consent.user_id == fresh_user.id,
                    User.is_active.is_(True),
                )
                .with_for_update()
                .execution_options(populate_existing=True)
            )
        ).first()
        if row is None:
            raise ApiError(status_code=404, detail="consent not found", code="not_found")
        consent, therapist = row
        if consent.status != "active":
            # Nothing is being served under a revoked grant; there is no key
            # material to refresh. Flat 404 mirrors the revoke-read posture.
            raise ApiError(status_code=404, detail="consent not found", code="not_found")
        consent.ephemeral_pub = body.ephemeral_pub
        consent.wrapped_key = wrapped
        await advance_sharing_revisions(
            session,
            patient_ids=[fresh_user.id],
            therapist_ids=[consent.therapist_id],
        )
        await append_access_log(
            session,
            actor_id=fresh_user.id,
            actor_role=fresh_user.role,
            user_id=fresh_user.id,
            action="rewrap",
        )
        try:
            await session.commit()
        except StaleDataError:
            # 2026-09-21 audit A-5: only the patient lock is held here, so a
            # concurrent therapist deletion can cascade-delete this consent
            # between the read and the flush — the UPDATE then matches zero
            # rows and SQLAlchemy raises. The grant vanished server-side;
            # the honest answer is the same flat 404 the read paths give,
            # never a 500.
            raise ApiError(status_code=404, detail="consent not found", code="not_found") from None
        try:
            await session.refresh(consent)
        except ObjectDeletedError:
            # Final verification 2026-09-22: the commit above can race the
            # same concurrent therapist deletion — the UPDATE landed, the
            # cascade then removed the row before this reload. The grant is
            # gone either way; the honest answer stays the flat 404, never
            # a 500.
            raise ApiError(status_code=404, detail="consent not found", code="not_found") from None
        return _consent_out(consent, therapist)


@router.delete(
    "/{consent_id}",
    status_code=204,
    dependencies=[
        Depends(make_rate_limiter("consents-revoke", "auth_rate_limit", "auth_rate_window"))
    ],
)
async def revoke_consent(
    consent_id: str,
    request: Request,
    user: User = Depends(require_regular_user),
    session: AsyncSession = Depends(get_session),
    x_account_verifier: str | None = Header(default=None),
    x_step_up_proof: str | None = Header(default=None),
):
    verifier = x_account_verifier if isinstance(x_account_verifier, str) else None
    # M-B1 (2026-09-26): epoch captured at entry; enforced inside the
    # patient fence below (the M-2 pattern — see grant_consent).
    expected_epoch = user.token_epoch
    await _require_step_up_or_verifier(
        user,
        action="sharing_revoke",
        proof=x_step_up_proof,
        verifier=verifier,
        request=request,
        session=session,
    )
    # This is the counterpart to the therapist content-read fence. It owns
    # the patient key until the cleared key material and revoked status are
    # committed, so no new read can see active consent after this returns.
    async with sharing_locks.hold(sharing_patient_lock_key(user.id)):
        fresh_user = await session.get(User, user.id, populate_existing=True)
        if fresh_user is None or not fresh_user.is_active:
            raise ApiError(status_code=404, detail="account not found", code="not_found")
        if fresh_user.token_epoch != expected_epoch:
            # M-B1 (2026-09-26): pre-rotation bearer+verifier must not
            # retire a grant after the session itself was retired.
            raise ApiError(status_code=401, detail="invalid token", code="unauthorized")
        consent = (
            (
                await session.execute(
                    select(Consent)
                    .join(User, Consent.therapist_id == User.id)
                    .where(
                        Consent.id == consent_id,
                        Consent.user_id == fresh_user.id,
                        User.is_active.is_(True),
                    )
                    .with_for_update()
                    .execution_options(populate_existing=True)
                )
            )
            .scalars()
            .first()
        )
        if consent is None:
            raise ApiError(status_code=404, detail="consent not found", code="not_found")
        if consent.status != "revoked":
            revoked_at = utcnow()
            revoked_share_voice = bool(consent.share_voice)
            consent.status = "revoked"
            consent.revoked_at = revoked_at
            # Nothing left to unwrap: the wrapped key and the ephemeral
            # public key are the grant's key material — cleared, not
            # archived. The caseload summary rides the same rule.
            consent.wrapped_key = None
            consent.ephemeral_pub = None
            consent.summary_blob = None
            consent.summary_eph_pub = None
            consent.summary_updated_at = None
            await add_consent_event(
                session,
                ConsentEvent(
                    user_id=fresh_user.id,
                    kind="sharing",
                    action="withdrawn",
                    disclosure=consent.disclosure,
                    consent_id=consent.id,
                    # Preserve the scope that was actually withdrawn in the
                    # immutable event before clearing live authorization.
                    share_voice=revoked_share_voice,
                    occurred_at=revoked_at,
                ),
                permission_increasing=False,
            )
            consent.share_voice = False
            await advance_sharing_revisions(
                session,
                patient_ids=[fresh_user.id],
                therapist_ids=[consent.therapist_id],
            )
            await append_access_log(
                session,
                actor_id=fresh_user.id,
                actor_role=fresh_user.role,
                user_id=fresh_user.id,
                action="revoke",
            )
            try:
                await session.commit()
            except StaleDataError:
                # 2026-09-21 audit A-5: same race as the rewrap path — a
                # concurrent therapist deletion cascade-deleted the consent
                # between the read and this flush. Flat 404, never a 500.
                raise ApiError(
                    status_code=404, detail="consent not found", code="not_found"
                ) from None


@router.put(
    "/{consent_id}/share-voice",
    response_model=ConsentOut,
    dependencies=[
        Depends(make_rate_limiter("consents-share-voice", "auth_rate_limit", "auth_rate_window"))
    ],
)
async def set_share_voice(
    consent_id: str,
    body: ShareVoiceRequest,
    request: Request,
    user: User = Depends(require_regular_user),
    session: AsyncSession = Depends(get_session),
    x_account_verifier: str | None = Header(default=None),
    x_step_up_proof: str | None = Header(default=None),
):
    """Toggle the per-therapist voice-sharing grant (VOICE_PLAN 2026-09-29).

    Same re-auth + fence discipline as revoke: X-Account-Verifier required,
    patient fence held across the read-modify-write, epoch re-checked
    inside. Only an ACTIVE consent can widen or narrow a live share — a
    revoked one has no key material to hear anything with (409). Both
    transitions are audit-logged as the patient's own actions.
    """
    # M1 remediation (audit 2026-09-29): flat 404 while the voice feature
    # is administratively off, matching the /audio router (a disabled
    # deployment must not advertise the feature). Checked in the BODY so
    # the authenticate → role → flag wall order holds.
    if not bool(getattr(request.app.state.settings, "audio_enabled", False)):
        raise ApiError(status_code=404, detail="not found", code="not_found")
    verifier = x_account_verifier if isinstance(x_account_verifier, str) else None
    expected_epoch = user.token_epoch
    await _require_step_up_or_verifier(
        user,
        action="sharing_voice",
        proof=x_step_up_proof,
        verifier=verifier,
        request=request,
        session=session,
    )
    async with sharing_locks.hold(sharing_patient_lock_key(user.id)):
        fresh_user = await session.get(User, user.id, populate_existing=True)
        if fresh_user is None or not fresh_user.is_active:
            raise ApiError(status_code=404, detail="account not found", code="not_found")
        if fresh_user.token_epoch != expected_epoch:
            raise ApiError(status_code=401, detail="invalid token", code="unauthorized")
        consent_row = (
            await session.execute(
                select(Consent, User)
                .join(User, Consent.therapist_id == User.id)
                .where(
                    Consent.id == consent_id,
                    Consent.user_id == fresh_user.id,
                    User.is_active.is_(True),
                )
                .with_for_update()
                .execution_options(populate_existing=True)
            )
        ).first()
        if consent_row is None:
            raise ApiError(status_code=404, detail="consent not found", code="not_found")
        consent, therapist = consent_row
        if consent.status != "active":
            raise ApiError(
                status_code=409,
                detail="consent is revoked; re-grant it before changing scopes",
                code="conflict",
            )
        if bool(consent.share_voice) != body.enabled:
            consent.share_voice = body.enabled
            await add_consent_event(
                session,
                ConsentEvent(
                    user_id=fresh_user.id,
                    kind="sharing_voice",
                    action="granted" if body.enabled else "withdrawn",
                    disclosure=consent.disclosure,
                    consent_id=consent.id,
                    share_voice=body.enabled,
                    occurred_at=utcnow(),
                ),
                permission_increasing=body.enabled,
            )
            await advance_sharing_revisions(
                session,
                patient_ids=[fresh_user.id],
                therapist_ids=[consent.therapist_id],
            )
            await append_access_log(
                session,
                actor_id=fresh_user.id,
                actor_role=fresh_user.role,
                user_id=fresh_user.id,
                action="share_voice_on" if body.enabled else "share_voice_off",
            )
            try:
                await session.commit()
            except StaleDataError:
                raise ApiError(
                    status_code=404, detail="consent not found", code="not_found"
                ) from None
        return _consent_out(consent, therapist)
