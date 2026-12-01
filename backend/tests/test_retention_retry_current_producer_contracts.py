"""Real retry-state evolution reaches the current sleep/callback interface."""

import asyncio
from types import SimpleNamespace

import pytest

from app import main


@pytest.mark.asyncio
@pytest.mark.parametrize("random_value", [0.0, 0.5])
async def test_retention_retry_uses_exponential_backoff_and_caps_the_delay(
    monkeypatch, caplog, random_value
):
    app = SimpleNamespace(
        state=SimpleNamespace(
            audit_maintenance_retry_needed=True,
            audit_maintenance_retry_delay_seconds=main.AUDIT_MAINTENANCE_CATCHUP_SECONDS,
        )
    )
    delays, calls = [], []

    async def sleep(seconds):
        delays.append(seconds)
        if len(delays) == 8:
            raise asyncio.CancelledError

    async def failed_audit(actual_app):
        assert actual_app is app
        calls.append("audit")
        raise RuntimeError("declared maintenance-provider outage")

    async def questions(actual_app):
        calls.append("questions")

    monkeypatch.setattr(main.asyncio, "sleep", sleep)
    monkeypatch.setattr(main.random, "random", lambda: random_value)
    monkeypatch.setattr(main, "_prune_access_log_once", failed_audit)
    monkeypatch.setattr(main, "_prune_expired_questions_once", questions)
    with pytest.raises(asyncio.CancelledError):
        await main._access_log_retention_sweep(app)
    multiplier = 0.8 + 0.4 * random_value
    assert delays == pytest.approx([base * multiplier for base in [1, 2, 4, 8, 16, 32, 60, 60]])
    assert calls == ["audit"] * 7
    assert app.state.audit_maintenance_retry_delay_seconds == 60
    assert [
        record.name
        for record in caplog.records
        if record.message == "retention sweep failed; retrying shortly"
    ] == ["mindpattern"] * 7


@pytest.mark.parametrize(
    ("backlog", "seconds", "expected_work"),
    [
        ({}, 86_400, "audit"),
        ({"question_retention_backlog": True}, 1, "questions"),
        ({"auxiliary_retention_backlog": True}, 1, "audit"),
        ({"audit_verification_backlog": True}, 1, "audit"),
    ],
)
async def test_retention_schedules_idle_and_each_backlog_independently(
    monkeypatch, backlog, seconds, expected_work
):
    app = SimpleNamespace(state=SimpleNamespace(**backlog))
    delays, work = [], []

    async def sleep(delay):
        delays.append(delay)
        if len(delays) == 2:
            raise asyncio.CancelledError

    async def audit(_app):
        work.append("audit")

    async def questions(_app):
        work.append("questions")

    monkeypatch.setattr(main.asyncio, "sleep", sleep)
    monkeypatch.setattr(main, "_prune_access_log_once", audit)
    monkeypatch.setattr(main, "_prune_expired_questions_once", questions)
    with pytest.raises(asyncio.CancelledError):
        await main._access_log_retention_sweep(app)
    assert delays == [seconds, seconds]
    assert work == [expected_work]


async def test_processing_keys_are_purged_each_second_while_idle(monkeypatch):
    delays, purges = [], []
    app = SimpleNamespace(
        state=SimpleNamespace(key_store=SimpleNamespace(purge_expired=lambda: purges.append(True)))
    )

    async def sleep(delay):
        delays.append(delay)
        if len(delays) == 2:
            raise asyncio.CancelledError

    monkeypatch.setattr(main.asyncio, "sleep", sleep)
    with pytest.raises(asyncio.CancelledError):
        await main._processing_key_sweep(app)
    assert delays == [1, 1]
    assert purges == [True, True]


async def test_account_deletion_worker_caps_failure_backoff_at_idle_interval(monkeypatch):
    delays, failures = [], []
    wakeup = asyncio.Event()
    app = SimpleNamespace(
        state=SimpleNamespace(
            account_deletion_backlog=False,
            account_deletion_wakeup=wakeup,
            metrics=SimpleNamespace(observe_account_deletion_failure=failures.append),
        )
    )

    async def wait_for(awaitable, *, timeout):
        awaitable.close()
        delays.append(timeout)
        if len(delays) == 8:
            raise asyncio.CancelledError
        raise TimeoutError

    async def purge(actual):
        assert actual is app
        raise RuntimeError("declared worker failure")

    monkeypatch.setattr(main.asyncio, "wait_for", wait_for)
    monkeypatch.setattr(main, "_purge_deleted_account_once", purge)
    with pytest.raises(asyncio.CancelledError):
        await main._account_deletion_sweep(app)
    assert delays == [60, 2, 4, 8, 16, 32, 60, 60]
    assert failures == ["state"] * 7
