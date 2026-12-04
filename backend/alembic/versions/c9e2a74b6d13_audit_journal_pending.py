"""Keep committed independent-journal writes retryable through process restarts."""

import sqlalchemy as sa
from alembic import op

revision = "c9e2a74b6d13"
down_revision = "b8f2c4a6d9e1"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "audit_journal_pending",
        sa.Column("user_id", sa.String(32), nullable=False),
        sa.Column("chain_seq", sa.BigInteger(), nullable=False),
        sa.PrimaryKeyConstraint("user_id", "chain_seq"),
        sa.ForeignKeyConstraint(
            ["user_id", "chain_seq"],
            ["access_log.user_id", "access_log.chain_seq"],
            ondelete="RESTRICT",
        ),
    )


def downgrade():
    # Do not discard committed evidence that the independent file still lacks.
    if (
        not op.get_context().as_sql
        and op.get_bind().execute(sa.text("SELECT 1 FROM audit_journal_pending LIMIT 1")).scalar()
    ):
        raise RuntimeError("drain the independent audit journal before downgrade")
    op.drop_table("audit_journal_pending")
