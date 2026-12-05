"""Async engine / session wiring (SQLite for tests+dev, PostgreSQL for prod).

Schema lifecycle: Alembic migrations (backend/alembic/, configured by
backend/alembic.ini) are the source of truth for schema change. The initial
revision reproduces exactly what ``init_models`` creates, so:

- fresh dev/test databases: ``init_models`` (create_all) builds the schema
  directly without running migrations for each test;
- production upgrade path: ``alembic upgrade head`` (see
  backend/alembic/README.md);
- databases created before migrations existed: independently establish the
  matching historical revision before stamping that revision, then upgrade.
  Stamping today's head does not apply missing schema changes.

After any change to app/models.py, generate the next revision with
``alembic revision --autogenerate`` and review it before committing —
create_all will NOT apply changes to existing databases.
"""

from __future__ import annotations

import sqlite3
from typing import Any

from sqlalchemy import event
from sqlalchemy.engine import make_url
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.pool import NullPool, StaticPool

from .models import Base

# Keep readiness independent of Alembic's CLI/runtime import path. Update
# this with the newest single Alembic head whenever a revision is added.
SCHEMA_HEAD = "e5a48d1b7f62"


def rowcount(result: Any) -> int:
    """rowcount of a DML execution() result.

    SQLAlchemy types AsyncSession.execute as returning Result, whose stubs
    carry no rowcount — but every DML execution returns a CursorResult at
    runtime on all three drivers here (aiosqlite, asyncpg, tests' doubles).
    getattr keeps the type-checkers honest without a cast at each site.
    """
    return int(getattr(result, "rowcount", 0))


def _matches_constraint(
    exc: IntegrityError, pg_code: str, sqlite_codes: tuple[int, ...], sqlite_message: str
) -> bool:
    """Use driver error codes before consulting older wrappers' SQLite messages."""
    cause = getattr(exc, "orig", None)
    if cause is None:
        return False
    sqlstate = getattr(cause, "sqlstate", None) or getattr(cause, "pgcode", None)
    if sqlstate is not None:
        return sqlstate == pg_code
    sqlite_code = getattr(cause, "sqlite_errorcode", None)
    if sqlite_code not in (None, sqlite3.SQLITE_CONSTRAINT):
        return sqlite_code in sqlite_codes
    return str(cause).lower().startswith(sqlite_message)


def is_unique_violation(exc: IntegrityError) -> bool:
    return _matches_constraint(
        exc,
        "23505",
        (
            sqlite3.SQLITE_CONSTRAINT_PRIMARYKEY,
            sqlite3.SQLITE_CONSTRAINT_UNIQUE,
            sqlite3.SQLITE_CONSTRAINT_ROWID,
        ),
        "unique constraint",
    )


def is_foreign_key_violation(exc: IntegrityError) -> bool:
    return _matches_constraint(
        exc, "23503", (sqlite3.SQLITE_CONSTRAINT_FOREIGNKEY,), "foreign key constraint"
    )


def build_engine(
    database_url: str,
    *,
    pool_size: int = 5,
    max_overflow: int = 10,
    pool_timeout: int = 30,
    statement_timeout_ms: int = 30_000,
    idle_in_transaction_timeout_ms: int = 300_000,
) -> AsyncEngine:
    if database_url.startswith("sqlite"):
        # Keep an in-memory SQLite database on a shared connection. File databases can use
        # independent connections.
        database = make_url(database_url).database
        in_memory = not database or database == ":memory:"
        engine = create_async_engine(
            database_url,
            poolclass=StaticPool if in_memory else NullPool,
            connect_args={"check_same_thread": False},
            hide_parameters=True,
            echo=False,
        )

        # SQLite ships with foreign keys OFF by default, which silently turns
        # every ondelete=CASCADE in models.py into decoration — orphan rows
        # (e.g. entries written by a request racing account deletion) commit
        # cleanly. Postgres enforces FKs natively; make SQLite match.
        @event.listens_for(engine.sync_engine, "connect")
        def _configure_sqlite(dbapi_connection, _record):  # pragma: no cover - driver hook
            cursor = dbapi_connection.cursor()
            cursor.execute("PRAGMA foreign_keys=ON")
            if not in_memory:
                # Set the busy timeout before requesting WAL mode because the journal-mode
                # change itself takes a lock.
                cursor.execute("PRAGMA busy_timeout=30000")
                cursor.execute("PRAGMA journal_mode=WAL")
            cursor.close()

        return engine
    # Apply configured pool and server timeout limits to PostgreSQL connections.
    return create_async_engine(
        database_url,
        hide_parameters=True,
        echo=False,
        pool_pre_ping=True,
        pool_size=pool_size,
        max_overflow=max_overflow,
        pool_timeout=pool_timeout,
        connect_args={
            "server_settings": {
                "statement_timeout": str(statement_timeout_ms),
                "idle_in_transaction_session_timeout": str(idle_in_transaction_timeout_ms),
            }
        },
    )


def build_sessionmaker(engine: AsyncEngine) -> async_sessionmaker[AsyncSession]:
    return async_sessionmaker(engine, expire_on_commit=False)


async def init_models(engine: AsyncEngine) -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
