"""Version therapist notes for optimistic concurrency. An edit advances the version only
when the stored version matches the one the clinician read.

Revision ID: b5d9a3e7f1c8
Revises: e8b2d6f4a1c7
Create Date: 2026-09-26 00:00:00.000000
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "b5d9a3e7f1c8"
down_revision: str | Sequence[str] | None = "e8b2d6f4a1c7"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "therapist_notes",
        sa.Column(
            "version",
            sa.BigInteger(),
            nullable=False,
            server_default=sa.text("1"),
        ),
    )


def downgrade() -> None:
    op.drop_column("therapist_notes", "version")
