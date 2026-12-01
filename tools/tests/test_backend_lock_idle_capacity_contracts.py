"""An idle native dedicated slot must preserve unrelated-user progress."""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest


def test_native_idle_slot_is_reused_before_two_new_users_share_fallback(monkeypatch):
    root = Path(__file__).resolve().parents[2]
    monkeypatch.syspath_prepend(str(root))
    monkeypatch.syspath_prepend(str(root / "backend"))
    monkeypatch.setenv("MINDPATTERN_ENV", "development")

    async def exercise():
        from app.locks import UserLocks

        from tools.tests.test_backend_overflow_lock_contracts import (
            checkpoint,
            colliding_pair,
            fill_native_registry,
            idle,
            key,
        )

        registry = UserLocks()
        old = registry.hold(key())
        await old.__aenter__()
        old_open = True
        first, second = colliding_pair(registry)
        first_entered, second_started, second_entered, release = (
            asyncio.Event() for _ in range(4)
        )
        tasks = []

        async def first_user():
            async with registry.hold(first):
                first_entered.set()
                await release.wait()

        async def second_user():
            second_started.set()
            async with registry.hold(second):
                second_entered.set()
                await release.wait()

        try:
            async with fill_native_registry(registry):
                # Release a real dedicated guard; do not edit the registry or
                # its native capacity. Its idle slot can serve the first user.
                await old.__aexit__(None, None, None)
                old_open = False
                tasks.append(asyncio.create_task(first_user()))
                await checkpoint(first_entered, *tasks)
                tasks.append(asyncio.create_task(second_user()))
                await checkpoint(second_started, *tasks)
                assert second_entered.is_set(), (
                    "an available dedicated slot must prevent unnecessary "
                    "fallback serialization of these two distinct users"
                )
                release.set()
                await asyncio.gather(*tasks)
        finally:
            release.set()
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            if old_open:
                await old.__aexit__(None, None, None)
        idle(registry)

    asyncio.run(exercise())


def test_lock_registry_defaults_keep_shards_bounded_and_sharing_keys_distinct(
    monkeypatch,
):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "backend"))

    from app.locks import (
        UserLocks,
        sharing_patient_lock_key,
        sharing_therapist_lock_key,
    )

    registry = UserLocks(max_keys=1)
    assert len(registry._overflow_shards) == 16
    with pytest.raises(ValueError, match=r"^max_keys must be positive$"):
        UserLocks(max_keys=0)
    assert sharing_patient_lock_key("member") == "sharing-patient:member"
    assert sharing_therapist_lock_key("member") == "sharing-therapist:member"


def test_lock_registry_keeps_idle_entries_that_do_not_need_eviction(monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "backend"))

    from app.locks import UserLocks

    async def exercise():
        registry = UserLocks(max_keys=3)
        async with registry.hold("first"):
            pass
        async with registry.hold("second") as second:
            assert second.locked()
        async with registry.hold("third") as third:
            assert third.locked()

        async with registry.hold("fourth"):
            async with registry.hold("second") as reused_second:
                assert reused_second is second
            async with registry.hold("third") as reused_third:
                assert reused_third is third

    asyncio.run(exercise())
