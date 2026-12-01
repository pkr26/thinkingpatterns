"""Native authorized pre-flush entry signing preserves default-v1 decryption."""

import json
import os
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from sqlalchemy import select

from app import models
from app.models import Entry, EntryGuardBootstrap
from app.security import crypto, entry_guard


@pytest.mark.asyncio
async def test_trusted_entry_bootstrap_advances_each_page_before_marking_complete(monkeypatch):
    now = datetime(2026, 10, 6, tzinfo=timezone.utc)
    monkeypatch.setattr(models, "utcnow", lambda: now)
    marker = EntryGuardBootstrap(id=1, completed_at=None)
    entries = [Entry(id=identifier, aad_guard_version=0) for identifier in ("e1", "e2")]
    expected_pages = iter([(None, entries[:1]), ("e1", entries[1:]), ("e2", [])])
    seal = Mock()
    monkeypatch.setattr(entry_guard, "seal_entry_guard", seal)

    async def scalars(query):
        page = next(expected_pages, None)
        assert page is not None, "bootstrap repeated an already consumed page"
        cursor, records = page
        expected = select(Entry).order_by(Entry.id).limit(1)
        if cursor is not None:
            expected = expected.where(Entry.id > cursor)
        assert query.compare(expected), "bootstrap did not advance past the previous page"
        return SimpleNamespace(all=lambda: records)

    session = SimpleNamespace(
        get=AsyncMock(return_value=marker),
        scalars=AsyncMock(side_effect=scalars),
        commit=AsyncMock(),
    )

    @asynccontextmanager
    async def sessionmaker():
        yield session

    count = await entry_guard.bootstrap_trusted_entries(sessionmaker, object(), batch_size=1)

    assert count == 2
    assert next(expected_pages, None) is None
    assert [call.args[0] for call in seal.call_args_list] == entries
    assert session.commit.await_count == 3
    assert marker.completed_at == now


def test_native_guard_signs_an_authorized_unflushed_entry_with_the_default_version(settings):
    user_id = uuid.uuid4().hex
    client_id = "native-authorized-default-version"
    key = os.urandom(32)
    plain = json.dumps({"v": 1, "text": "A quiet ordinary note."}).encode()
    blob = crypto.encrypt(key, plain, crypto.entry_aad_v2(user_id, client_id, 1))
    # A genuine native SQLAlchemy Entry before its mapped column defaults
    # execute at flush. The public signer explicitly supplies version1 for
    # this authorized write; no database or private MAC helper is replaced.
    row = Entry(user_id=user_id, client_entry_id=client_id, blob=blob)
    entry_guard.seal_entry_guard(row, settings, v2_bound=True)
    bindings = entry_guard.guarded_entry_aads(row, settings)
    assert len(bindings) == 1
    assert crypto.decrypt(key, row.blob, bindings[0]) == plain
