"""Offline recovery of a database staged by the backup restore procedure."""

from __future__ import annotations

import asyncio
import hashlib
import re
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Annotated, Literal

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy import func, select, text, union
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

from .db import SCHEMA_HEAD, build_engine, build_sessionmaker

SHA256 = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]
ObjectID = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{32}$")]
EvidenceReference = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4096)
]
MAX_EVIDENCE_BYTES = 32 * 1024 * 1024
RECOVERY_ARCHIVE = re.compile(r"mindpattern-(\d{8}T\d{6}Z)\.dump\.enc")


class RecoveryRefusal(RuntimeError):
    pass


class Evidence(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Review(Evidence):
    archive_sha256: SHA256
    erasures_sha256: SHA256
    audio_sha256: SHA256
    audit_journal_sha256: SHA256
    audit_checkpoint_reference: EvidenceReference
    credentials_and_sharing_reference: EvidenceReference
    operator: EvidenceReference


class DeletionReceipt(Evidence):
    user_id: ObjectID
    role: Literal["user", "therapist"]
    token_epoch: int = Field(ge=1, le=2**63 - 1)
    auth_secret_version: int = Field(ge=1, le=2**31 - 1)
    deleted_at: AwareDatetime
    expires_at: AwareDatetime
    record_version: Literal[1]
    record_mac: SHA256


class Erasures(Evidence):
    source: EvidenceReference
    covered_from: AwareDatetime
    covered_through: AwareDatetime
    erased_owner_ids: list[ObjectID] = Field(max_length=250_000)
    deletion_receipts: list[DeletionReceipt] = Field(default_factory=list, max_length=250_000)


class AudioInventory(Evidence):
    source: EvidenceReference
    scope: Literal["verified", "disabled"]
    attachments: dict[ObjectID, SHA256] = Field(max_length=250_000)


def _read_evidence(path: Path) -> bytes:
    try:
        with path.open("rb") as handle:
            value = handle.read(MAX_EVIDENCE_BYTES + 1)
    except OSError:
        raise RecoveryRefusal("a required recovery evidence file is unavailable") from None
    if not value or len(value) > MAX_EVIDENCE_BYTES:
        raise RecoveryRefusal("a required recovery evidence file is empty or too large")
    return value


def _load_evidence(directory: Path):
    from pydantic import ValidationError

    review_bytes = _read_evidence(directory / "review.json")
    try:
        review = Review.model_validate_json(review_bytes)
        erasure_bytes = _read_evidence(directory / "erasures.json")
        audio_bytes = _read_evidence(directory / "audio.json")
        if (
            hashlib.sha256(erasure_bytes).hexdigest() != review.erasures_sha256
            or hashlib.sha256(audio_bytes).hexdigest() != review.audio_sha256
        ):
            raise RecoveryRefusal("the review does not bind these evidence files")
        erasures = Erasures.model_validate_json(erasure_bytes)
        audio = AudioInventory.model_validate_json(audio_bytes)
    except ValidationError:
        raise RecoveryRefusal("a recovery evidence file is malformed") from None
    if len(set(erasures.erased_owner_ids)) != len(erasures.erased_owner_ids):
        raise RecoveryRefusal("erasure evidence contains duplicate owner IDs")
    return review, erasures, audio, hashlib.sha256(review_bytes).hexdigest()


async def _quarantine(connection: AsyncConnection, *, lock: bool = False):
    present = await connection.scalar(
        text(
            "SELECT EXISTS (SELECT FROM pg_catalog.pg_namespace WHERE nspname = 'mindpattern_recovery')"
        )
    )
    if not present:
        return None
    query = "SELECT * FROM mindpattern_recovery.quarantine WHERE id = 1"
    row = (await connection.execute(text(query + (" FOR UPDATE" if lock else "")))).mappings()
    state = row.one_or_none()
    if state is None:
        raise RecoveryRefusal("recovery quarantine has no approval record")
    return state


async def require_recovery_approval(connection: AsyncConnection) -> None:
    state = await _quarantine(connection)
    if state is not None and (
        state["restored_at"] is None
        or state["approved_at"] is None
        or state["evidence_sha256"] is None
    ):
        raise RecoveryRefusal("database is quarantined pending recovery approval")


def _validate_coverage(state, review: Review, erasures: Erasures) -> None:
    archive = RECOVERY_ARCHIVE.fullmatch(state["archive_name"])
    if archive is None or review.archive_sha256 != state["archive_sha256"]:
        raise RecoveryRefusal("the review is for a different database snapshot")
    # Old quarantine rows and v1 sidecars have no authenticated timing.
    snapshot_started = state.get("snapshot_started_at") or datetime.fromtimestamp(0, UTC)
    if (
        snapshot_started > state["quarantined_at"]
        or erasures.covered_from > snapshot_started
        or erasures.covered_through < state["quarantined_at"]
        or erasures.covered_through > datetime.now(UTC)
    ):
        raise RecoveryRefusal("independent erasure evidence does not cover the recovery window")


async def _check_audit(session: AsyncSession, settings, expected_hash: str) -> None:
    from .api._audit import build_journal_evidence_index, verify_access_log_chain
    from .models import AccessLog, AuditChainState

    if not settings.audit_journal_path:
        raise RecoveryRefusal("the independent audit checkpoint is not mounted")
    journal = Path(settings.audit_journal_path)
    with journal.open("rb") as handle:
        if hashlib.file_digest(handle, "sha256").hexdigest() != expected_hash:
            raise RecoveryRefusal("the mounted audit journal differs from the reviewed checkpoint")
    cutoff = datetime.now(UTC) - timedelta(days=settings.access_log_retention_days)
    keyring = settings.audit_mac_keyring
    if not keyring:
        raise RecoveryRefusal("audit verification keys are unavailable")
    owners = union(select(AuditChainState.user_id), select(AccessLog.user_id)).subquery()
    with build_journal_evidence_index(str(journal)) as index:
        if index.corrupt:
            raise RecoveryRefusal("the mounted audit journal is corrupt")
        rows = await session.stream_scalars(select(owners.c.user_id).order_by(owners.c.user_id))
        try:
            async for owner in rows:
                state = await session.get(AuditChainState, owner)
                checkpoint = index.get(owner)
                if (
                    state is None
                    or checkpoint is not None
                    and (
                        checkpoint.seq != state.head_seq or checkpoint.entry_hash != state.head_hash
                    )
                ):
                    raise RecoveryRefusal(
                        "the audit journal and database do not share a checkpoint"
                    )
                proof = await verify_access_log_chain(
                    session,
                    owner,
                    mac_keys=keyring,
                    current_mac_key_version=settings.audit_mac_key_version,
                    retention_cutoff=cutoff,
                    journal_evidence=index,
                )
                if not proof.ok:
                    raise RecoveryRefusal("a restored audit chain could not be authenticated")
                if checkpoint is None and (proof.rows_checked or state.head_at >= cutoff):
                    raise RecoveryRefusal("a retained audit chain lacks its independent checkpoint")
        finally:
            await rows.close()
        after = None
        while journal_owners := index.owner_ids_after(after, 500):
            count = await session.scalar(
                select(func.count())
                .select_from(AuditChainState)
                .where(AuditChainState.user_id.in_(journal_owners))
            )
            if count != len(journal_owners):
                raise RecoveryRefusal("the audit journal contains an unmatched checkpoint")
            after = journal_owners[-1]
    with journal.open("rb") as handle:
        if hashlib.file_digest(handle, "sha256").hexdigest() != expected_hash:
            raise RecoveryRefusal("the mounted audit checkpoint changed during verification")


async def _check_audio(session: AsyncSession, settings, evidence: AudioInventory) -> None:
    from .models import AudioAttachment, AudioDeletion
    from .services.audio_store import store_for_object

    if await session.scalar(select(AudioDeletion.id).limit(1)) is not None:
        raise RecoveryRefusal("audio deletion work is outstanding")
    if evidence.scope == "disabled" and (settings.audio_enabled or evidence.attachments):
        raise RecoveryRefusal("disabled audio evidence does not match the recovery configuration")
    seen = 0
    rows = await session.stream_scalars(select(AudioAttachment).execution_options(yield_per=100))
    try:
        async for attachment in rows:
            expected = evidence.attachments.get(attachment.id)
            if evidence.scope != "verified" or expected is None:
                raise RecoveryRefusal(
                    "a restored recording is absent from the reviewed audio inventory"
                )
            if not 0 < attachment.size_bytes <= settings.audio_max_body_bytes:
                raise RecoveryRefusal("a restored recording exceeds the configured size limit")
            store = store_for_object(settings, attachment)
            body = await store.get(attachment.storage_key, max_bytes=attachment.size_bytes)
            if len(body) != attachment.size_bytes or hashlib.sha256(body).hexdigest() != expected:
                raise RecoveryRefusal(
                    "a restored recording differs from the reviewed audio inventory"
                )
            seen += 1
    finally:
        await rows.close()
    if seen != len(evidence.attachments):
        raise RecoveryRefusal("the reviewed audio inventory contains an unmatched recording")


async def _check_erasures(session: AsyncSession, erasures: Erasures) -> None:
    from .models import AccountDeletionJob, User

    if await session.scalar(select(AccountDeletionJob.user_id).limit(1)) is not None:
        raise RecoveryRefusal("account deletion work is outstanding")
    ids = erasures.erased_owner_ids
    for offset in range(0, len(ids), 500):
        if await session.scalar(
            select(User.id).where(User.id.in_(ids[offset : offset + 500])).limit(1)
        ):
            raise RecoveryRefusal("a post-snapshot erased account is still present")


def _validated_receipts(settings, erasures: Erasures):
    from .config import MAX_TOKEN_TTL_SECONDS
    from .models import AccountDeletionTombstone
    from .security.deletion_tombstone import verifies_deletion_tombstone

    rows = {}
    owner_ids = set(erasures.erased_owner_ids)
    now = datetime.now(UTC)
    for receipt in erasures.deletion_receipts:
        row = AccountDeletionTombstone(**receipt.model_dump())
        if (
            row.user_id in rows
            or row.user_id not in owner_ids
            or row.deleted_at.microsecond != 0
            or not erasures.covered_from <= row.deleted_at <= erasures.covered_through
            or row.expires_at != row.deleted_at + timedelta(seconds=MAX_TOKEN_TTL_SECONDS)
            or not verifies_deletion_tombstone(
                row,
                secret=settings.auth_token_secret,
                auth_secret_version=settings.auth_secret_version,
                now=now,
            )
        ):
            raise RecoveryRefusal("a deletion receipt is invalid for this recovery")
        rows[row.user_id] = row
    return rows


async def _restore_receipts(session: AsyncSession, receipts, *, verify_only: bool) -> None:
    from .models import AccountDeletionTombstone

    for owner, receipt in receipts.items():
        existing = await session.get(AccountDeletionTombstone, owner)
        if existing is not None and all(
            getattr(existing, field) == getattr(receipt, field)
            for field in DeletionReceipt.model_fields
        ):
            continue
        if verify_only:
            raise RecoveryRefusal("an authenticated deletion receipt was not preserved")
        await session.merge(receipt)
    if not verify_only:
        await session.commit()


async def _reconcile_erasures(session: AsyncSession, settings, erasures: Erasures) -> None:
    from .models import AccountDeletionJob, User
    from .services.account_deletion import purge_one_account_page, stage_account_deletion
    from .services.audio_store import drain_audio_deletions

    ids = erasures.erased_owner_ids
    already_staged = (
        select(AccountDeletionJob.user_id).where(AccountDeletionJob.user_id == User.id).exists()
    )
    for offset in range(0, len(ids), 500):
        users = await session.scalars(
            select(User).where(User.id.in_(ids[offset : offset + 500]), ~already_staged)
        )
        for user in users:
            stage_account_deletion(session, user)
        await session.commit()
    stalled_owners: set[str | None] = set()
    for _ in range(1000):
        progress = await purge_one_account_page(session, settings)
        await session.commit()
        removed = await drain_audio_deletions(session, settings)
        if not removed and not progress.backlog:
            break
        if removed or progress.rows_deleted:
            stalled_owners.clear()
        elif progress.user_id in stalled_owners:
            # The purge worker rotates jobs by last attempt, so a second
            # stalled pass means the remaining work must wait for a retry.
            break
        else:
            stalled_owners.add(progress.user_id)
    await _check_erasures(session, erasures)


async def _offline_recovery(command: str, directory: Path | None) -> None:
    from .config import settings

    if not settings.database_url.startswith("postgresql+asyncpg://"):
        if command == "check" and settings.database_url.startswith("sqlite"):
            return
        raise RecoveryRefusal("this recovery procedure requires PostgreSQL")
    engine = build_engine(settings.database_url, idle_in_transaction_timeout_ms=0)
    try:
        async with engine.begin() as connection:
            if command == "check":
                await require_recovery_approval(connection)
                return
            if not await connection.scalar(text("SELECT pg_try_advisory_xact_lock(727273)")):
                raise RecoveryRefusal(
                    "another recovery operation or API process owns this database"
                )
            state = await _quarantine(connection, lock=True)
            if state is None or state["restored_at"] is None or state["approved_at"] is not None:
                raise RecoveryRefusal("the target is not an unapproved completed restore")
            if command == "migrate":
                migration = await asyncio.create_subprocess_exec(
                    sys.executable, "-m", "alembic", "upgrade", "head"
                )
                if await migration.wait() != 0:
                    raise RecoveryRefusal("offline recovery migration failed")
                return
            if directory is None:
                raise RecoveryRefusal("an evidence directory is required")
            revision = await connection.scalar(text("SELECT version_num FROM alembic_version"))
            if revision != SCHEMA_HEAD:
                raise RecoveryRefusal("the restored database must match this release schema")
            review, erasures, audio, evidence_hash = _load_evidence(directory)
            _validate_coverage(state, review, erasures)
            receipts = _validated_receipts(settings, erasures)
            async with build_sessionmaker(engine)() as session:
                if command == "reconcile":
                    await _reconcile_erasures(session, settings, erasures)
                    await _restore_receipts(session, receipts, verify_only=False)
                    return
                await _check_erasures(session, erasures)
                await _restore_receipts(session, receipts, verify_only=True)
                await _check_audit(session, settings, review.audit_journal_sha256)
                await _check_audio(session, settings, audio)
            await connection.execute(
                text(
                    "UPDATE mindpattern_recovery.quarantine SET approved_at = clock_timestamp(), "
                    "evidence_sha256 = :digest WHERE id = 1"
                ),
                {"digest": evidence_hash},
            )
    finally:
        await engine.dispose()


def main() -> int:
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("check", "migrate", "reconcile", "approve"))
    parser.add_argument("--evidence", type=Path)
    args = parser.parse_args()
    try:
        asyncio.run(_offline_recovery(args.command, args.evidence))
    except RecoveryRefusal as exc:
        print(f"recovery: {exc}", file=sys.stderr)
        return 1
    except Exception:
        print(
            "recovery: required database, evidence, or storage verification failed", file=sys.stderr
        )
        return 1
    if args.command == "approve":
        print(
            "recovery: approved; retain the reviewed evidence and verify readiness before reopening"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
