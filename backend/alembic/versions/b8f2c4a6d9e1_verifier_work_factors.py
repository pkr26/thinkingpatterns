"""Preserve the scrypt work factor of new login and recovery hashes."""

import sqlalchemy as sa
from alembic import op

revision = "b8f2c4a6d9e1"
down_revision = "f4a2d8c6b901"
branch_labels = None
depends_on = None


def upgrade():
    # Work factors cannot be recovered from existing hashes. NULL keeps
    # their interpretation with the operator's configured legacy factor.
    op.add_column("users", sa.Column("scrypt_verifier_n", sa.Integer(), nullable=True))
    op.add_column("users", sa.Column("recovery_verifier_n", sa.Integer(), nullable=True))


def downgrade():
    op.drop_column("users", "recovery_verifier_n")
    op.drop_column("users", "scrypt_verifier_n")
