"""Add a per-account measures revision so paged readers can detect writes that change the
collection between requests.

Revision ID: c8d2f6b1a9e4
Revises: d7c1f4a8e2b9
Create Date: 2026-09-21 00:00:00.000000
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "c8d2f6b1a9e4"
down_revision: str | Sequence[str] | None = "d7c1f4a8e2b9"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # A server default backfills deployed account rows and also keeps direct
    # administrative inserts compatible with the model's create_all schema.
    with op.batch_alter_table("users") as batch_op:
        batch_op.add_column(
            sa.Column(
                "measures_revision",
                sa.BigInteger(),
                nullable=False,
                server_default=sa.text("0"),
            )
        )


def downgrade() -> None:
    with op.batch_alter_table("users") as batch_op:
        batch_op.drop_column("measures_revision")
