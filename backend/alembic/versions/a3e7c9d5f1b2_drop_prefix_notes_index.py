"""Drop the redundant therapist/patient note index. The remaining covering index has the
same leading columns.

Revision ID: a3e7c9d5f1b2
Revises: c8d2f6b1a9e4
Create Date: 2026-09-21 00:00:00.000000
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op

revision: str = "a3e7c9d5f1b2"
down_revision: str | Sequence[str] | None = "c8d2f6b1a9e4"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.drop_index("ix_notes_therapist_patient", table_name="therapist_notes")


def downgrade() -> None:
    op.create_index(
        "ix_notes_therapist_patient",
        "therapist_notes",
        ["therapist_id", "user_id"],
    )
