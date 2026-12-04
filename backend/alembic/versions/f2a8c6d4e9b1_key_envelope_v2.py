"""Add the v2 client key envelope and KDF parameters. Existing accounts remain on v1 until
a client wraps its current data key and upgrades.

Revision ID: f2a8c6d4e9b1
Revises: d7f1c5a9b3e0
Create Date: 2026-09-26 00:00:00.000000
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "f2a8c6d4e9b1"
down_revision: str | Sequence[str] | None = "d7f1c5a9b3e0"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "users",
        sa.Column("key_scheme", sa.String(8), nullable=False, server_default=sa.text("'v1'")),
    )
    op.add_column("users", sa.Column("wrapped_data_key", sa.LargeBinary(), nullable=True))
    op.add_column("users", sa.Column("kdf_params", sa.String(256), nullable=True))


def downgrade() -> None:
    op.drop_column("users", "kdf_params")
    op.drop_column("users", "wrapped_data_key")
    op.drop_column("users", "key_scheme")
