"""Add a keyed MAC over each audit row's chain position. Existing rows have no MAC because
the migration does not have the runtime secret.

Revision ID: b7f2d8a4e6c1
Revises: a4e8c1f6b9d3
Create Date: 2026-09-27
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "b7f2d8a4e6c1"
down_revision: str | Sequence[str] | None = "a4e8c1f6b9d3"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # Plain nullable ADD COLUMN: valid on both PostgreSQL (ADD COLUMN) and
    # SQLite (null add is fine without table rebuild).
    op.add_column("access_log", sa.Column("entry_mac", sa.String(length=64), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("access_log") as batch:
        batch.drop_column("entry_mac")
