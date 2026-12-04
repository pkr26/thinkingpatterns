"""Bind pairing to its recipient and retain original clinical ciphertext."""

import sqlalchemy as sa
from alembic import op

revision = "d4b36f7c28a1"
down_revision = "c9e2a74b6d13"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("pairing_codes", sa.Column("recipient_key", sa.Text(), nullable=True))
    # Only newly issued codes establish who saw the current key.
    op.execute("UPDATE pairing_codes SET consumed_at = CURRENT_TIMESTAMP WHERE consumed_at IS NULL")
    op.add_column("therapist_notes", sa.Column("migration_key_id", sa.String(128), nullable=True))
    op.add_column(
        "therapist_notes", sa.Column("migration_source_blob", sa.LargeBinary(), nullable=True)
    )
    op.add_column(
        "therapist_note_revisions", sa.Column("migrated_blob", sa.LargeBinary(), nullable=True)
    )


def downgrade():
    # The old schema cannot retain both representations of a migrated history.
    if op.get_bind().scalar(
        sa.text("SELECT EXISTS (SELECT 1 FROM therapist_notes WHERE migration_key_id IS NOT NULL)")
    ):
        raise RuntimeError("downgrade would discard clinical migration evidence")
    op.drop_column("therapist_note_revisions", "migrated_blob")
    op.drop_column("therapist_notes", "migration_source_blob")
    op.drop_column("therapist_notes", "migration_key_id")
    op.drop_column("pairing_codes", "recipient_key")
