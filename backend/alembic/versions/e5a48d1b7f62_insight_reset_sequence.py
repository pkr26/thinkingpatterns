"""Keep the analysis generation across a journal reset."""

import sqlalchemy as sa
from alembic import op

revision = "e5a48d1b7f62"
down_revision = "d4b36f7c28a1"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "users",
        sa.Column(
            "insight_reset_seq", sa.BigInteger(), nullable=False, server_default=sa.text("0")
        ),
    )

    # Older servers kept derived records when a journal was emptied. If all current
    # entries arrived strictly after the latest analysis, none could have contributed.
    # Compare server receipt times, never the writer's editable calendar date. SQLite
    # normalizes legacy timestamp text and treats submillisecond ties conservatively.
    sqlite = op.get_bind().dialect.name == "sqlite"
    receipt = "julianday(e.received_at)" if sqlite else "e.received_at"
    computed = "julianday(created_at)" if sqlite else "created_at"
    op.execute(
        sa.text(f"""
        WITH saved AS (
            SELECT user_id, MAX({computed}) AS analyzed_at, MAX(state_seq) AS seq
            FROM insights
            WHERE kind IN ('brain', 'patterns', 'question')
            GROUP BY user_id
            HAVING COUNT({computed}) = COUNT(*)
        )
        UPDATE users SET insight_reset_seq = CASE
            WHEN saved.seq >= 9007199254740991 THEN 9007199254740991 ELSE saved.seq + 1 END
        FROM saved
        WHERE users.id = saved.user_id
          AND EXISTS (SELECT 1 FROM entries e WHERE e.user_id = saved.user_id)
          AND NOT EXISTS (
              SELECT 1 FROM entries e WHERE e.user_id = saved.user_id
                AND ({receipt} IS NULL OR {receipt} <= saved.analyzed_at)
          )
    """)
    )
    op.execute("""
        UPDATE users SET patients_revision = patients_revision + 1
        WHERE patients_revision < 9223372036854775807 AND id IN (
            SELECT c.therapist_id FROM consents c JOIN users p ON p.id = c.user_id
            WHERE p.insight_reset_seq > 0 AND c.summary_blob IS NOT NULL
        )
    """)
    op.execute("""
        UPDATE consents SET summary_blob = NULL, summary_eph_pub = NULL, summary_updated_at = NULL
        WHERE user_id IN (SELECT id FROM users WHERE insight_reset_seq > 0)
    """)
    op.execute("""
        DELETE FROM insights WHERE kind IN ('brain', 'patterns', 'question')
          AND user_id IN (SELECT id FROM users WHERE insight_reset_seq > 0)
    """)


def downgrade() -> None:
    op.drop_column("users", "insight_reset_seq")
