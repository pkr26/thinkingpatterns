"""Audit helpers remain usable before the ASGI application is constructed."""

from __future__ import annotations

import asyncio
import hashlib
import os
import subprocess
import sys
from collections.abc import Callable
from dataclasses import FrozenInstanceError
from datetime import datetime, timezone
from inspect import signature
from pathlib import Path

import pytest


def _run_standalone(check: Callable[[], None]) -> None:
    module = Path(__file__).resolve()
    backend = module.parents[2] / "backend"
    environment = {
        name: value
        for name, value in os.environ.items()
        if not name.startswith("MINDPATTERN_")
    }
    environment["MINDPATTERN_ENV"] = "development"
    result = subprocess.run(
        [
            sys.executable,
            "-I",
            "-B",
            "-c",
            (
                "import runpy, sys\n"
                "sys.path.insert(0, sys.argv[1])\n"
                "namespace = runpy.run_path(sys.argv[2])\n"
                "assert 'app.main' not in sys.modules\n"
                "namespace[sys.argv[3]]()\n"
                "assert 'app.main' not in sys.modules\n"
            ),
            str(backend),
            str(module),
            check.__name__,
        ],
        cwd=backend,
        env=environment,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert result.returncode == 0, result.stderr


def _check_unconfigured_audit() -> None:

    from app.api import _audit

    assert _audit.audit_journal_health() == (True, None)
    assert _audit._effective_mac_keys(None, None, None) == ({}, 1)


def test_unconfigured_audit_is_healthy_and_has_an_empty_legacy_key_ring():
    _run_standalone(_check_unconfigured_audit)


def _check_standalone_legacy_retention() -> None:

    from app.api import _audit
    from app.db import build_engine, build_sessionmaker
    from app.models import Base

    async def prune_standalone_chain():
        engine = build_engine("sqlite+aiosqlite://")
        try:
            async with engine.begin() as connection:
                await connection.run_sync(Base.metadata.create_all)
            sessions = build_sessionmaker(engine)
            async with sessions() as session:
                key = b"s" * 32
                await _audit.append_access_log(
                    session,
                    actor_id="a" * 32,
                    actor_role="patient",
                    user_id="b" * 32,
                    action="read_entries",
                    at=datetime(2026, 10, 1, tzinfo=timezone.utc),
                    mac_key=key,
                    allow_new_chain=True,
                )
                await session.commit()
                assert (
                    await _audit.prune_access_logs(
                        session,
                        cutoff=datetime(2026, 10, 4, tzinfo=timezone.utc),
                        mac_key=key,
                    )
                    == 1
                )
        finally:
            await engine.dispose()

    asyncio.run(asyncio.wait_for(prune_standalone_chain(), timeout=10))


def test_standalone_legacy_retention_has_no_implicit_journal_target():
    _run_standalone(_check_standalone_legacy_retention)


def _check_standalone_journal_health() -> None:

    from app.api import _audit

    try:
        _audit._set_journal_health(False, "io_failure")
        assert _audit.audit_journal_health() == (False, "io_failure")
        _audit._set_journal_health(True)
        assert _audit.audit_journal_health() == (True, None)
    finally:
        _audit._set_journal_health(True)


def test_standalone_journal_health_retains_named_failures_and_recovers():
    _run_standalone(_check_standalone_journal_health)


def _check_audit_runtime_defaults() -> None:
    from app.api import _audit
    from app.locks import UserLocks

    assert _audit.logger.name == _audit.__name__
    assert isinstance(_audit._audit_chain_locks, UserLocks)
    with _audit._journal_io_lock:
        assert _audit._journal_io_lock.acquire(blocking=False)
        _audit._journal_io_lock.release()
    assert _audit._journal_index_cache is None
    assert _audit._journal_index_cache_source is None
    assert _audit._journal_index_cache_fingerprint is None
    assert _audit.CHAIN_HASH_HEX == len(hashlib.sha256().hexdigest())
    assert _audit.APPEND_MAX_ATTEMPTS == 3
    append_options = signature(_audit.append_access_log).parameters
    assert append_options["allow_new_chain"].default is False


def test_standalone_audit_runtime_defaults():
    _run_standalone(_check_audit_runtime_defaults)


def _check_audit_maintenance_limits() -> None:
    from app.api import _audit
    from sqlalchemy.sql import Select

    class EmptyMaintenanceSession:
        def __init__(self):
            self.limits = []

        async def execute(self, statement):
            self.record_limit(statement)
            return self

        async def scalar(self, statement):
            self.record_limit(statement)

        def record_limit(self, statement):
            assert isinstance(statement, Select)
            self.limits.append(statement.compile().params["param_1"])

        def scalars(self):
            return self

        def all(self):
            return []

        def __iter__(self):
            return iter(())

    async def collect_empty_maintenance_limits():
        session = EmptyMaintenanceSession()
        key = b"f" * 32
        cutoff = datetime(2026, 10, 4, tzinfo=timezone.utc)
        assert (
            await _audit.prune_access_logs(
                session, cutoff=cutoff, mac_key=key, journal_evidence={}
            )
            == 0
        )
        assert await _audit.seal_legacy_audit_states(session, mac_key=key) == 0
        return session.limits

    assert asyncio.run(collect_empty_maintenance_limits()) == [501, 5_001, 1, 500]
    assert _audit.AUDIT_PRUNE_ROW_BATCH == 500
    assert _audit.AUDIT_LEGACY_SEAL_ROW_BUDGET == 100_000
    verify_options = signature(_audit.verify_access_log_chain_incremental).parameters
    assert verify_options["row_budget"].default == 500


def test_standalone_audit_maintenance_limits():
    _run_standalone(_check_audit_maintenance_limits)


def _check_audit_diagnostic_record_defaults() -> None:
    from app.api import _audit

    empty_trail = _audit.ChainVerification(ok=True, rows_checked=0)
    assert empty_trail.broken_at_seq is None
    assert empty_trail.reason is None
    assert empty_trail.legacy_rows == 0

    placeholder_index = _audit.JournalEvidenceIndex("unused-by-constructor")
    assert placeholder_index.corrupt is False
    assert _audit.JOURNAL_CORRUPTION_KEY == "__journal_corrupt__"
    evidence = _audit.JournalEvidence(
        1, "a" * 64, "b" * 64, "2026-10-01T00:00:00+00:00"
    )
    assert evidence.conflict is False
    with pytest.raises(FrozenInstanceError):
        evidence.seq = 2


def test_standalone_audit_diagnostic_record_defaults():
    _run_standalone(_check_audit_diagnostic_record_defaults)
