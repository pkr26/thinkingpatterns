"""Record the patient's voice-transcription consent, disclosure version and processing
policy so a grant can be checked before dispatch.

Revision ID: c3e7f1a9d2b4
Revises: b7f2d8a4e6c1
Create Date: 2026-09-29 00:00:00.000000
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "c3e7f1a9d2b4"
down_revision: str | Sequence[str] | None = "b7f2d8a4e6c1"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "users",
        sa.Column("voice_consent", sa.Boolean(), nullable=False, server_default=sa.text("false")),
    )
    op.add_column("users", sa.Column("voice_consent_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("users", sa.Column("voice_consent_disclosure", sa.String(64), nullable=True))
    op.add_column("users", sa.Column("voice_consent_policy", sa.String(64), nullable=True))


def downgrade() -> None:
    op.drop_column("users", "voice_consent_policy")
    op.drop_column("users", "voice_consent_disclosure")
    op.drop_column("users", "voice_consent_at")
    op.drop_column("users", "voice_consent")
