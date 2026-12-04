"""Entry sync: the server receives, stores, and returns opaque blobs.

It cannot decrypt them (no key) and it never learns their length-bounded
content beyond what the client chose to put in the encrypted payload.

Enforced here beyond blob opacity:
  * entry_date is client-supplied, so it is bounded to "not before the
    account existed (minus one day of timezone grace)" and to "not after server-UTC today
    plus one day of forward grace" (clients send their DEVICE-LOCAL date:
    a UTC+14 user's morning entry is already tomorrow in UTC, and must not
    be rejected all morning; wider future-dating would let a client write
    entries far ahead of their local calendar).
  * a per-account storage quota (entry count + total ciphertext bytes)
    bounds recompute/export memory and database growth.
"""

from __future__ import annotations

import base64
import binascii
import re
from datetime import date as date_type, datetime, timedelta, timezone

from fastapi import APIRouter, Depends, Query, Request, Response
from sqlalchemy import delete, func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from ..cache import make_rate_limiter
from ..db import is_unique_violation as _is_unique_violation, rowcount as db_rowcount
from ..deps import (
    ApiError,
    ensure_no_rekey,
    ensure_session_not_revoked,
    get_session,
    require_regular_user,
)
from ..locks import UserLocks, lifecycle_locks
from ..models import MAX_INSIGHT_SEQUENCE, AudioAttachment, Consent, Entry, Insight, User, utcnow
from ..schemas import (
    CLIENT_ID_PATTERN,
    AudioAttachmentMeta,
    EntryCreate,
    EntryOut,
    EntryReplace,
    entry_out,
)
from ..security.crypto import MIN_BLOB_SIZE, TamperError
from ..security.entry_guard import seal_entry_guard, validate_entry_guard
from ._paging import (
    MAX_COLLECTION_REVISION,
    assert_expected_revision,
    collection_changed_error,
    emit_page_headers,
    parse_expected_revision,
    select_byte_page,
    verify_fetched_page,
)
from ._sharing_state import advance_counterpart_revisions_for_deletion

__all__ = [
    "MAX_COLLECTION_REVISION",
    "assert_expected_revision",
    "collection_changed_error",
    "parse_expected_revision",
]

router = APIRouter(prefix="/entries", tags=["entries"])

# How far before account creation an entry may claim to have been written.
# One day of grace absorbs timezone skew between the client's "today" and
# the server's UTC created_at.
BACKDATE_GRACE_DAYS = 1

# How far past server-UTC today an entry may claim. The client sends its
# device-local date; east of UTC that date is already tomorrow while the
# user's morning is still ongoing. One day absorbs every real timezone
# (UTC+14 max) without opening meaningful future-dating.
FORWARD_GRACE_DAYS = 1

# A journal entry may legitimately carry about 1.1 MiB of ciphertext, but a
# 500-row response used to turn one ordinary history request into hundreds
# of MiB of base64 JSON.  Bound a page by *raw* ciphertext bytes; base64/JSON
# overhead means the wire response is larger, but still remains a deliberately
# small, mobile-manageable unit.  The schema's single-entry ceiling is below
# this value, so a valid entry can always fit in one page.
ENTRY_PAGE_BLOB_BYTES = 2 * 1024 * 1024

ENTRIES_REVISION_HEADER = "X-Entries-Revision"

_user_locks = UserLocks()
_CLIENT_ENTRY_ID_RE = re.compile(CLIENT_ID_PATTERN)


async def current_entries_revision(session: AsyncSession, user_id: str) -> int:
    """Return a freshly selected entry collection marker.

    A missing owner can only arise when a deployment violates the normal
    lifecycle fence across processes.  It is still safer to make a caller
    retry than to emit an offset page without a valid snapshot marker.
    """
    revision = await session.scalar(select(User.entries_revision).where(User.id == user_id))
    if revision is None:
        raise collection_changed_error("entries", ENTRIES_REVISION_HEADER)
    return int(revision)


async def audio_meta_map(
    session: AsyncSession, user_id: str, client_entry_ids: list[str]
) -> dict[str, AudioAttachmentMeta]:
    """Return unexpired recording metadata for the selected entry IDs without fetching
    audio objects.
    """
    if not client_entry_ids:
        return {}
    rows = (
        await session.execute(
            select(
                AudioAttachment.client_entry_id,
                AudioAttachment.id,
                AudioAttachment.expires_at,
            ).where(
                AudioAttachment.user_id == user_id,
                AudioAttachment.client_entry_id.in_(client_entry_ids),
                AudioAttachment.expires_at > utcnow(),
            )
        )
    ).all()
    return {
        row.client_entry_id: AudioAttachmentMeta(attachment_id=row.id, expires_at=row.expires_at)
        for row in rows
    }


async def delete_attachment_for_entry(
    session: AsyncSession, settings, user_id: str, client_entry_id: str
) -> None:
    """Remove the entry's recording pointer and enqueue durable object deletion in the
    entry transaction, allowing storage failures to be retried.
    """
    from ..services.audio_store import get_audio_store_cached

    row = (
        (
            await session.execute(
                select(AudioAttachment).where(
                    AudioAttachment.user_id == user_id,
                    AudioAttachment.client_entry_id == client_entry_id,
                )
            )
        )
        .scalars()
        .first()
    )
    if row is None:
        return
    from ..services.audio_store import enqueue_audio_delete

    enqueue_audio_delete(session, row, store=get_audio_store_cached(settings))
    await session.delete(row)


async def _increment_entries_revision(session: AsyncSession, user: User) -> int:
    """Atomically advance an owner's entry marker in the write transaction."""
    result = await session.execute(
        update(User)
        .where(User.id == user.id, User.entries_revision < MAX_COLLECTION_REVISION)
        .values(entries_revision=User.entries_revision + 1)
    )
    if db_rowcount(result) != 1:
        # Do not commit the paired entry write if the marker cannot advance:
        # an unmarked mutation could otherwise make a continuation drift.
        raise ApiError(
            status_code=503,
            detail="unable to advance entries revision; retry shortly",
            code="service_unavailable",
            headers={"Retry-After": "1"},
        )
    # UPDATE synchronization differs by driver/session configuration; an
    # explicit refresh keeps a subsequently reused ORM user authoritative.
    await session.refresh(user, attribute_names=["entries_revision"])
    return user.entries_revision


def _blob_length(session: AsyncSession):
    """Byte length of a LargeBinary column, per dialect. Postgres's
    octet_length is the unambiguous bytea size function (length() DOES
    accept bytea there, but naming it explicitly keeps the intent obvious
    and dialect-symmetric); SQLite's length() counts blob bytes. Shared by
    the entries quota check and the recompute corpus loader (insights.py)
    so the two can never drift apart."""
    if session.bind.dialect.name == "postgresql":
        return func.octet_length(Entry.blob)
    return func.length(Entry.blob)


async def _assert_within_quota(session: AsyncSession, user: User, incoming: int, settings) -> None:
    # Writes maintain these usage counters in the same transaction as the entry.
    count = int(user.entry_count or 0)
    total_bytes = int(user.entry_blob_bytes or 0)
    if count >= settings.max_entries_per_user:
        raise ApiError(
            status_code=413,
            detail=f"storage quota reached ({settings.max_entries_per_user} entries)",
            code="quota_exceeded",
        )
    if total_bytes + incoming > settings.max_user_blob_bytes:
        raise ApiError(
            status_code=413,
            detail="storage quota reached (total size)",
            code="blob_quota_exceeded",
        )


async def _assert_replacement_within_quota(
    session: AsyncSession, user: User, old_size: int, incoming: int, settings
) -> None:
    """Check the replacement's change in ciphertext size against the account's
    maintained byte counter.
    """
    total = int(user.entry_blob_bytes or 0)
    if total - old_size + incoming > settings.max_user_blob_bytes:
        raise ApiError(
            status_code=413,
            detail="storage quota reached (total size)",
            code="blob_quota_exceeded",
        )


def _decode_entry_blob(value: str) -> bytes:
    try:
        blob = base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError):
        raise ApiError(
            status_code=422, detail="blob must be base64", code="validation_error"
        ) from None
    if len(blob) < MIN_BLOB_SIZE:
        raise ApiError(
            status_code=422,
            detail=f"blob must be at least {MIN_BLOB_SIZE} bytes",
            code="validation_error",
        )
    return blob


def _validate_entry_date(entry_date: date_type, user: User) -> None:
    """Validate create and replacement dates against the server's UTC day."""
    today = datetime.now(timezone.utc).date()
    if entry_date > today + timedelta(days=FORWARD_GRACE_DAYS):
        raise ApiError(
            status_code=422, detail="entry_date cannot be in the future", code="validation_error"
        )
    # Earliest believable entry: the account's creation day, or the server's
    # today if UTC ran ahead of the client's local calendar — whichever is
    # earlier — minus one day of timezone grace.
    created_day = user.created_at.date() if user.created_at else today
    earliest = min(created_day, today) - timedelta(days=BACKDATE_GRACE_DAYS)
    if entry_date < earliest:
        raise ApiError(
            status_code=422,
            detail="entry_date is before this account existed",
            code="validation_error",
        )


async def _fresh_active_entry_user(
    session: AsyncSession, user_id: str, expected_epoch: int
) -> User:
    """Recheck the account under its lifecycle lock before writing, so an intervening
    logout or credential change is observed.
    """
    fresh = await session.get(User, user_id, populate_existing=True)
    if fresh is None or not fresh.is_active or fresh.token_epoch != expected_epoch:
        raise ApiError(status_code=401, detail="invalid token", code="unauthorized")
    await ensure_no_rekey(session, user_id)
    return fresh


async def _retire_empty_journal_analysis(
    session: AsyncSession, user: User, *, last_entry_deleted: bool
) -> None:
    """Forget derived journal content in the entry transaction, retaining its replay boundary."""
    latest_seq = await session.scalar(
        select(func.max(Insight.state_seq)).where(Insight.user_id == user.id)
    )
    if latest_seq is not None:
        await session.execute(delete(Insight).where(Insight.user_id == user.id))
    if last_entry_deleted or latest_seq is not None:
        user.insight_reset_seq = min(
            MAX_INSIGHT_SEQUENCE, max(user.insight_reset_seq, latest_seq or 0) + 1
        )
    cleared = await session.execute(
        update(Consent)
        .where(Consent.user_id == user.id, Consent.summary_blob.is_not(None))
        .values(summary_blob=None, summary_eph_pub=None, summary_updated_at=None)
    )
    if db_rowcount(cleared):
        await advance_counterpart_revisions_for_deletion(
            session, account_id=user.id, therapist=False
        )


@router.post(
    "",
    response_model=EntryOut,
    status_code=201,
    dependencies=[
        Depends(make_rate_limiter("entries-create", "entries_rate_limit", "entries_rate_window"))
    ],
)
async def create_entry(
    body: EntryCreate,
    request: Request,
    user: User = Depends(require_regular_user),
    session: AsyncSession = Depends(get_session),
):
    blob = _decode_entry_blob(body.blob)
    expected_epoch = user.token_epoch

    # Serialize quota-check + insert per user: without the lock, N concurrent
    # creates each see the quota as un-consumed and all commit. The outer
    # lifecycle fence is shared with account deletion/logout, so a stale
    # authenticated request can neither race the user-row cascade nor write
    # after its epoch has been revoked.
    async with lifecycle_locks.hold(f"llm-lifecycle:{user.id}"):
        async with _user_locks.hold(f"entries:{user.id}"):
            fresh_user = await _fresh_active_entry_user(session, user.id, expected_epoch)
            await ensure_session_not_revoked(request, session)
            _validate_entry_date(body.entry_date, fresh_user)

            # Check the stable client ID before quota so offline retries can recognize a
            # successful earlier create.
            existing = await session.execute(
                select(Entry.id).where(
                    Entry.user_id == fresh_user.id, Entry.client_entry_id == body.client_entry_id
                )
            )
            if existing.scalar_one_or_none() is not None:
                raise ApiError(status_code=409, detail="entry already exists", code="conflict")
            # The client's authenticated data binds the first content version on creation.
            if body.content_version != 1:
                raise ApiError(
                    status_code=422,
                    detail="content_version must be 1 on create",
                    code="validation_error",
                )
            await _assert_within_quota(session, fresh_user, len(blob), request.app.state.settings)

            row = Entry(
                user_id=fresh_user.id,
                client_entry_id=body.client_entry_id,
                blob=blob,
                entry_date=body.entry_date,
                content_version=1,
            )
            seal_entry_guard(row, request.app.state.settings, v2_bound=False)
            if (
                fresh_user.entry_count == 0
                and await session.scalar(
                    select(Entry.id).where(Entry.user_id == fresh_user.id).limit(1)
                )
                is None
            ):
                # Older releases retained derived records after the last entry was deleted.
                # Retire those records before the first new entry makes this journal readable.
                await _retire_empty_journal_analysis(session, fresh_user, last_entry_deleted=False)
            session.add(row)
            try:
                # Commit the row, revision and quota counters together so readers observe
                # the same collection state.
                await _increment_entries_revision(session, fresh_user)
                await session.execute(
                    update(User)
                    .where(User.id == fresh_user.id)
                    .values(
                        entry_count=User.entry_count + 1,
                        entry_blob_bytes=User.entry_blob_bytes + len(blob),
                    )
                )
                await session.commit()
            except IntegrityError as exc:
                await session.rollback()
                if _is_unique_violation(exc):
                    # Concurrent sync of the same client_entry_id (e.g. an
                    # offline queue flushed twice): the unique index decides,
                    # the pre-check is fast-path.
                    raise ApiError(
                        status_code=409, detail="entry already exists", code="conflict"
                    ) from exc
                raise
            # Construct the response before relinquishing the lifecycle
            # fence. A concurrent account deletion may cascade this row as
            # soon as the fence opens, so a post-lock refresh could otherwise
            # turn a successfully committed create into a stale-row 500.
            await session.refresh(row)
            response = entry_out(row)
            await session.commit()
    return response


@router.put(
    "/{client_entry_id}",
    response_model=EntryOut,
    dependencies=[
        Depends(make_rate_limiter("entries-replace", "entries_rate_limit", "entries_rate_window"))
    ],
)
async def replace_entry(
    client_entry_id: str,
    body: EntryReplace,
    request: Request,
    user: User = Depends(require_regular_user),
    session: AsyncSession = Depends(get_session),
):
    """Atomically replace ciphertext for one stable client entry id.

    Mobile edits used to issue DELETE followed by POST. A network failure
    between those two independent commits permanently erased the original
    journal record. This PUT changes the opaque blob/date in one transaction
    and is safely retryable: replaying the same body leaves the same row.
    """
    if _CLIENT_ENTRY_ID_RE.fullmatch(client_entry_id) is None:
        raise ApiError(status_code=404, detail="entry not found", code="not_found")
    blob = _decode_entry_blob(body.blob)
    expected_epoch = user.token_epoch
    async with lifecycle_locks.hold(f"llm-lifecycle:{user.id}"):
        async with _user_locks.hold(f"entries:{user.id}"):
            fresh_user = await _fresh_active_entry_user(session, user.id, expected_epoch)
            await ensure_session_not_revoked(request, session)
            _validate_entry_date(body.entry_date, fresh_user)
            row = (
                (
                    await session.execute(
                        select(Entry).where(
                            Entry.user_id == fresh_user.id,
                            Entry.client_entry_id == client_entry_id,
                        )
                    )
                )
                .scalars()
                .first()
            )
            if row is None:
                raise ApiError(status_code=404, detail="entry not found", code="not_found")
            try:
                v2_bound = validate_entry_guard(row, request.app.state.settings)
            except TamperError:
                raise ApiError(
                    status_code=400,
                    detail="entry blob failed authentication",
                    code="entry_blob_invalid",
                ) from None
            # Accept only the next version bound into the replacement ciphertext. Competing
            # edits must refetch the current row.
            if body.content_version is not None and body.content_version != row.content_version + 1:
                raise ApiError(
                    status_code=409,
                    detail="entry was modified by another device; refetch and retry",
                    code="version_conflict",
                    headers={"Retry-After": "1"},
                )
            await _assert_replacement_within_quota(
                session, fresh_user, len(bytes(row.blob)), len(blob), request.app.state.settings
            )
            old_size = len(bytes(row.blob))
            changed = bytes(row.blob) != blob or row.entry_date != body.entry_date
            if changed:
                row.blob = blob
                row.entry_date = body.entry_date
                row.content_version = body.content_version or row.content_version + 1
                seal_entry_guard(row, request.app.state.settings, v2_bound=v2_bound)
                await _increment_entries_revision(session, fresh_user)
                if len(blob) != old_size:
                    await session.execute(
                        update(User)
                        .where(User.id == fresh_user.id)
                        .values(entry_blob_bytes=User.entry_blob_bytes + (len(blob) - old_size))
                    )
            await session.commit()
            await session.refresh(row)
            response = entry_out(row)
            await session.commit()
    return response


@router.get(
    "",
    response_model=list[EntryOut],
    dependencies=[
        Depends(make_rate_limiter("entries-read", "read_rate_limit", "read_rate_window"))
    ],
)
async def list_entries(
    response: Response,
    user: User = Depends(require_regular_user),
    session: AsyncSession = Depends(get_session),
    since: date_type | None = Query(default=None),
    # This exclusive upper bound pairs with the inclusive lower bound for calendar-range
    # queries.
    until: date_type | None = Query(default=None),
    offset: int = Query(default=0, ge=0, le=100_000),
    limit: int = Query(default=100, ge=1, le=500),
    page_bytes: int | None = Query(default=None, ge=1, le=ENTRY_PAGE_BLOB_BYTES),
    expected_revision: str | None = None,
):
    """Return one bounded ciphertext page.

    ``page_bytes`` is the explicit modern-client opt-in to a short page and
    ``X-Next-Offset`` continuation.  A legacy client does not understand that
    header, so it never receives a *short* byte-truncated page: if its
    requested page exceeds the hard response budget it gets an explicit 413
    instead of silently losing later history.  Metadata (id + byte length) is
    selected first; the database never materializes up to 500 full blobs just
    to discover a response would be too large.
    """
    expected_epoch = user.token_epoch
    expected = parse_expected_revision(expected_revision)
    async with lifecycle_locks.hold(f"llm-lifecycle:{user.id}"):
        async with _user_locks.hold(f"entries:{user.id}"):
            fresh_user = await _fresh_active_entry_user(session, user.id, expected_epoch)
            revision = await current_entries_revision(session, fresh_user.id)
            assert_expected_revision(
                expected,
                revision,
                collection="entries",
                header_name=ENTRIES_REVISION_HEADER,
            )
            metadata_query = select(Entry.id, _blob_length(session).label("blob_bytes")).where(
                Entry.user_id == fresh_user.id
            )
            if since is not None:
                metadata_query = metadata_query.where(Entry.entry_date >= since)
            if until is not None:
                metadata_query = metadata_query.where(Entry.entry_date < until)
            metadata_query = (
                # id breaks (entry_date, received_at) ties so paginated
                # clients see one stable order across pages.
                metadata_query.order_by(
                    Entry.entry_date.asc(), Entry.received_at.asc(), Entry.id.asc()
                )
                .offset(offset)
                # The extra metadata-only row says whether a full item-count
                # page has more history without loading another ciphertext.
                .limit(limit + 1)
            )
            metadata = (await session.execute(metadata_query)).all()
            requested = [(str(row[0]), int(row[1])) for row in metadata[:limit]]

            page = select_byte_page(
                requested,
                more_after_request=len(metadata) > limit,
                page_bytes=page_bytes,
                hard_budget=ENTRY_PAGE_BLOB_BYTES,
                collection="entry",
            )

            selected_ids = [entry_id for entry_id, _ in page.selected]
            ordered_rows: list[Entry] = []
            if selected_ids:
                rows = (
                    (
                        await session.execute(
                            select(Entry).where(
                                Entry.user_id == fresh_user.id, Entry.id.in_(selected_ids)
                            )
                        )
                    )
                    .scalars()
                    .all()
                )
                # Detect a page change between metadata sizing and the final ciphertext
                # fetch.
                ordered_rows = verify_fetched_page(
                    selected_ids,
                    rows,
                    byte_limit=page_bytes if page_bytes is not None else ENTRY_PAGE_BLOB_BYTES,
                    collection="entries",
                    header_name=ENTRIES_REVISION_HEADER,
                    revision=revision,
                )
            # Fetch recording metadata for the selected page without reading audio objects.
            audio_meta = await audio_meta_map(
                session, fresh_user.id, [row.client_entry_id for row in ordered_rows]
            )
            result = [
                entry_out(row, audio=audio_meta.get(row.client_entry_id)) for row in ordered_rows
            ]
            final_revision = await current_entries_revision(session, fresh_user.id)
            if final_revision != revision:
                raise collection_changed_error("entries", ENTRIES_REVISION_HEADER, final_revision)
            emit_page_headers(
                response,
                revision=revision,
                header_name=ENTRIES_REVISION_HEADER,
                has_more=page.has_more,
                rows_returned=len(result),
                offset=offset,
            )
    return result


@router.get(
    "/{client_entry_id}",
    response_model=EntryOut,
    dependencies=[
        Depends(make_rate_limiter("entries-read-one", "read_rate_limit", "read_rate_window"))
    ],
)
async def get_entry(
    client_entry_id: str,
    user: User = Depends(require_regular_user),
    session: AsyncSession = Depends(get_session),
):
    """Return one encrypted entry by its stable client ID so an offline uploader can
    verify the result of an earlier create.
    """
    if _CLIENT_ENTRY_ID_RE.fullmatch(client_entry_id) is None:
        raise ApiError(status_code=404, detail="entry not found", code="not_found")
    row = (
        (
            await session.execute(
                select(Entry).where(
                    Entry.user_id == user.id, Entry.client_entry_id == client_entry_id
                )
            )
        )
        .scalars()
        .first()
    )
    if row is None:
        raise ApiError(status_code=404, detail="entry not found", code="not_found")
    return entry_out(row)


@router.delete(
    "/{client_entry_id}",
    status_code=204,
    # Deletes hit the database like any other write; leaving them unlimited
    # let a valid token bypass every other bucket with raw DB load.
    dependencies=[
        Depends(make_rate_limiter("entries-delete", "read_rate_limit", "read_rate_window"))
    ],
)
async def delete_entry(
    client_entry_id: str,
    response: Response,
    request: Request,
    user: User = Depends(require_regular_user),
    session: AsyncSession = Depends(get_session),
):
    if _CLIENT_ENTRY_ID_RE.fullmatch(client_entry_id) is None:
        raise ApiError(status_code=404, detail="entry not found", code="not_found")
    # Use the same fence as create/replace.  A set-based DELETE is atomic by
    # itself, but without this lock it can interleave with a replacement that
    # already loaded the ORM row and turn an ordinary edit/delete race into a
    # stale-row database error at commit time.
    expected_epoch = user.token_epoch
    async with lifecycle_locks.hold(f"llm-lifecycle:{user.id}"):
        async with _user_locks.hold(f"entries:{user.id}"):
            fresh_user = await _fresh_active_entry_user(session, user.id, expected_epoch)
            await ensure_session_not_revoked(request, session)
            # Read only the stored byte length to adjust quota when the entry is deleted.
            doomed_size = (
                await session.execute(
                    select(_blob_length(session)).where(
                        Entry.user_id == fresh_user.id,
                        Entry.client_entry_id == client_entry_id,
                    )
                )
            ).scalar()
            result = await session.execute(
                delete(Entry).where(
                    Entry.user_id == fresh_user.id, Entry.client_entry_id == client_entry_id
                )
            )
            if db_rowcount(result) == 0:
                raise ApiError(status_code=404, detail="entry not found", code="not_found")
            await session.execute(
                update(User)
                .where(User.id == fresh_user.id)
                .values(
                    entry_count=User.entry_count - 1,
                    entry_blob_bytes=User.entry_blob_bytes - int(doomed_size or 0),
                )
            )
            await delete_attachment_for_entry(
                session, request.app.state.settings, fresh_user.id, client_entry_id
            )
            if (
                await session.scalar(
                    select(Entry.id).where(Entry.user_id == fresh_user.id).limit(1)
                )
                is None
            ):
                await _retire_empty_journal_analysis(session, fresh_user, last_entry_deleted=True)
            # Echo the revision after deletion so clients can continue paged sync.
            new_revision = await _increment_entries_revision(session, fresh_user)
            response.headers[ENTRIES_REVISION_HEADER] = str(new_revision)
            await session.commit()
