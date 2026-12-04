"""Record the recovery verifier scheme and store recovery timestamps as timezone-aware UTC
values on PostgreSQL. NULL and 1 identify legacy kits. Scheme 2 identifies domain-
separated verifiers.

Revision ID: a3f7c1d9b5e2
Revises: c8d5f2b6a4e7
Create Date: 2026-10-01
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "a3f7c1d9b5e2"
down_revision: str | Sequence[str] | None = "c8d5f2b6a4e7"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.batch_alter_table("users") as batch:
        batch.alter_column(
            "recovery_set_at",
            existing_type=sa.DateTime(),
            type_=sa.DateTime(timezone=True),
            existing_nullable=True,
        )
        batch.add_column(sa.Column("recovery_scheme", sa.SmallInteger(), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("users") as batch:
        batch.drop_column("recovery_scheme")
        batch.alter_column(
            "recovery_set_at",
            existing_type=sa.DateTime(timezone=True),
            type_=sa.DateTime(),
            existing_nullable=True,
        )
