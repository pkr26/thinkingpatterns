"""Add the entry content version used in authenticated data. Existing entries start at
version one, and replacements advance it.

Revision ID: d7c1f4a8e2b9
Revises: b1c7f2e9a4d6
Create Date: 2026-09-20 00:00:00.000000
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "d7c1f4a8e2b9"
down_revision: str | Sequence[str] | None = "b1c7f2e9a4d6"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "entries",
        sa.Column(
            "content_version",
            sa.BigInteger(),
            nullable=False,
            server_default=sa.text("1"),
        ),
    )


def downgrade() -> None:
    op.drop_column("entries", "content_version")
