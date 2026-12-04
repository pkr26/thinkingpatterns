"""Build a forward hash chain for each patient's access history. Backfill existing rows in
(at, id) order from a null initial hash. Verification of this history starts with the
migration.

Revision ID: c6e0b4f8a2d9
Revises: b5d9a3e7f1c8
Create Date: 2026-09-26 00:00:00.000000
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Sequence
from datetime import datetime, timezone

import sqlalchemy as sa
from alembic import op
from sqlalchemy import column, table

revision: str = "c6e0b4f8a2d9"
down_revision: str | Sequence[str] | None = "b5d9a3e7f1c8"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_access_log = table(
    "access_log",
    column("id", sa.String(32)),
    column("user_id", sa.String(32)),
    column("at", sa.DateTime(timezone=True)),
    column("chain_seq", sa.BigInteger()),
    column("prev_hash", sa.String(64)),
    column("entry_hash", sa.String(64)),
)


def _canonical_at(value) -> str:
    # The SAME canonical encoding as app/api/_audit.py (UTC isoformat of
    # the aware instant); alembic runs sync against the URL's sync driver.
    # A raw sa.text() SELECT bypasses SQLAlchemy type coercion entirely:
    # PostgreSQL hands back datetime objects while SQLite hands back the
    # ISO string the app's UTCDateTime type bound — accept both, normalize
    # to the identical instant either way (a naive value is the historical
    # UTC interpretation, exactly like UTCDateTime.process_result_value).
    if isinstance(value, str):
        value = datetime.fromisoformat(value)
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat()


def _entry_hash(prev_hash: str | None, actor_id: str, user_id: str, action: str, at) -> str:
    payload = json.dumps(
        [prev_hash or "", actor_id, user_id, action, _canonical_at(at)],
        separators=(",", ":"),
        ensure_ascii=True,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def upgrade() -> None:
    op.add_column(
        "access_log",
        sa.Column("chain_seq", sa.BigInteger(), nullable=False, server_default=sa.text("1")),
    )
    op.add_column("access_log", sa.Column("prev_hash", sa.String(64), nullable=True))
    op.add_column("access_log", sa.Column("entry_hash", sa.String(64), nullable=True))
    # Assign sequence numbers in (at, id) order before adding the unique constraint. All
    # preexisting rows initially share the default sequence.
    conn = op.get_bind()
    user_ids = [row[0] for row in conn.execute(sa.text("SELECT DISTINCT user_id FROM access_log"))]
    for user_id in user_ids:
        rows = conn.execute(
            sa.text(
                "SELECT id, actor_id, user_id, action, at FROM access_log "
                "WHERE user_id = :u ORDER BY at ASC, id ASC"
            ),
            {"u": user_id},
        ).fetchall()
        prev_hash: str | None = None
        for seq, (row_id, actor_id, _uid, action, at) in enumerate(rows, start=1):
            seal = _entry_hash(prev_hash, actor_id, user_id, action, at)
            conn.execute(
                _access_log.update()
                .where(_access_log.c.id == row_id)
                .values(chain_seq=seq, prev_hash=prev_hash, entry_hash=seal)
            )
            prev_hash = seal
    # Only now, with per-row seqs assigned, enforce the invariant.
    op.create_index(
        "uq_access_log_user_chain_seq",
        "access_log",
        ["user_id", "chain_seq"],
        unique=True,
    )


def downgrade() -> None:
    op.drop_index("uq_access_log_user_chain_seq", table_name="access_log")
    op.drop_column("access_log", "entry_hash")
    op.drop_column("access_log", "prev_hash")
    op.drop_column("access_log", "chain_seq")
