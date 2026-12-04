"""Configure Alembic for async SQLAlchemy. SQLite uses batch migrations for table
changes. PostgreSQL serializes migrations with a session advisory lock. The migration
environment reads the database URL without requiring application signing secrets.
"""

from __future__ import annotations

import asyncio
import logging
import os

from alembic import context
from sqlalchemy import Connection
from sqlalchemy.ext.asyncio import create_async_engine

from app.models import Base

logger = logging.getLogger("mindpattern.alembic")

config = context.config

target_metadata = Base.metadata

# Arbitrary fixed key for the migration advisory lock (any int64; stable
# across releases so every replica's migration runner contends on it).
ADVISORY_LOCK_ID = 727272


def _database_url() -> str:
    # Same default as app.config.Settings.database_url, without importing the
    # fail-closed app config (see module docstring).
    return os.getenv("MINDPATTERN_DB_URL", "sqlite+aiosqlite:///./mindpattern.db")


def _is_sqlite(url: str) -> bool:
    return url.startswith("sqlite")


def run_migrations_offline() -> None:
    url = _database_url()
    context.configure(
        url=url,
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
        render_as_batch=_is_sqlite(url),
        # Include column types and server defaults in generated schema comparisons.
        compare_type=True,
        compare_server_default=True,
    )
    with context.begin_transaction():
        context.run_migrations()


def do_run_migrations(connection: Connection) -> None:
    is_postgres = connection.dialect.name == "postgresql"
    if is_postgres:
        # Bound every wait BEFORE taking the advisory lock: lock_timeout
        # covers the lock acquisition itself, statement_timeout any single
        # slow DDL statement.
        connection.exec_driver_sql("SET lock_timeout = '15s'")
        connection.exec_driver_sql("SET statement_timeout = '300s'")
        connection.exec_driver_sql(f"SELECT pg_advisory_lock({ADVISORY_LOCK_ID})")
        # Commit the PostgreSQL preamble's implicit transaction so Alembic owns the DDL
        # transaction. The session advisory lock and timeout settings survive this commit.
        connection.commit()
    try:
        context.configure(
            connection=connection,
            target_metadata=target_metadata,
            render_as_batch=connection.dialect.name == "sqlite",
            # Same rationale as the offline branch above: without these two
            # flags, `alembic revision --autogenerate` (and the parity gate
            # that mirrors it) is blind to type/server-default drift.
            compare_type=True,
            compare_server_default=True,
        )
        with context.begin_transaction():
            context.run_migrations()
    finally:
        if is_postgres:
            try:
                connection.exec_driver_sql(f"SELECT pg_advisory_unlock({ADVISORY_LOCK_ID})")
            except Exception:  # the disconnect alone releases the lock
                logger.warning(
                    "pg_advisory_unlock failed; disconnect releases the lock", exc_info=True
                )


async def run_migrations_online() -> None:
    engine = create_async_engine(_database_url())
    try:
        async with engine.connect() as connection:
            await connection.run_sync(do_run_migrations)
    finally:
        await engine.dispose()


if context.is_offline_mode():
    run_migrations_offline()
else:
    asyncio.run(run_migrations_online())
