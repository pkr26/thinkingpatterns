"""Enforce one dated insight per user, kind and date. Keep the newest existing row by
(created_at, id) before adding the constraint. SQL treats null dates as distinct.

Revision ID: e930dbc4f001
Revises: 73031d06d71b
Create Date: 2026-09-07 12:00:00.000000
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op

revision: str = "e930dbc4f001"
down_revision: str | Sequence[str] | None = "73031d06d71b"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute(
        """
        DELETE FROM insights
        WHERE id IN (
            SELECT id
            FROM (
                SELECT
                    id,
                    ROW_NUMBER() OVER (
                        PARTITION BY user_id, kind, for_date
                        ORDER BY created_at DESC, id DESC
                    ) AS row_number
                FROM insights
                WHERE for_date IS NOT NULL
            ) AS ranked_dated_insights
            WHERE row_number > 1
        )
        """
    )
    with op.batch_alter_table("insights") as batch_op:
        batch_op.create_unique_constraint(
            "uq_insights_user_kind_date", ["user_id", "kind", "for_date"]
        )


def downgrade() -> None:
    with op.batch_alter_table("insights") as batch_op:
        batch_op.drop_constraint("uq_insights_user_kind_date", type_="unique")
