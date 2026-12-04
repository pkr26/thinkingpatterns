"""Add authenticator enrollment and replay-counter fields. NULL values preserve the
unenrolled state for existing accounts.

Revision ID: d4e5f6a7b8c9
Revises: b8f4e2a7c9d1
Create Date: 2026-09-22 00:00:00.000000
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "d4e5f6a7b8c9"
down_revision: str | Sequence[str] | None = "b8f4e2a7c9d1"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("users", sa.Column("totp_secret", sa.String(length=256), nullable=True))
    op.add_column("users", sa.Column("totp_enabled", sa.Boolean(), nullable=True))
    op.add_column("users", sa.Column("totp_last_counter", sa.Integer(), nullable=True))


def downgrade() -> None:
    op.drop_column("users", "totp_last_counter")
    op.drop_column("users", "totp_enabled")
    op.drop_column("users", "totp_secret")
