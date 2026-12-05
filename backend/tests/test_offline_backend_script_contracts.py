"""Behavior of local development commands using temporary or simulated services."""

from __future__ import annotations

import asyncio
import base64
import json
import sys
from datetime import date, timedelta

import httpx
import pytest

from app.db import build_engine, build_sessionmaker
from app.models import Base, User
from app.security import crypto
from scripts import loadtest, seed_demo


def test_seed_long_cli_uploads_early_activity_and_worry(monkeypatch):
    owner = "c" * 32
    end = date(2026, 10, 5)
    submitted = []
    data_key = None

    class FixedDate(date):
        @classmethod
        def today(cls):
            return end

    monkeypatch.setattr(seed_demo, "date", FixedDate)

    def handle(request):
        nonlocal data_key
        path = request.url.path
        if path == "/api/auth/register":
            return httpx.Response(201, json={"token": "demo-session", "user_id": owner})
        assert request.headers["Authorization"] == "Bearer demo-session"
        if path == "/api/entries":
            submitted.append(json.loads(request.content))
            return httpx.Response(201, json={})
        if path == "/api/processing/sessions":
            data_key = base64.b64decode(json.loads(request.content)["data_key"])
            return httpx.Response(201, json={"session_token": "demo-processing"})
        if path == "/api/insights/recompute":
            assert request.headers["X-Processing-Token"] == "demo-processing"
            return httpx.Response(
                200,
                json={
                    "phase": "insight",
                    "active_days": 84,
                    "analyzer": "brain",
                    "patterns_stored": 0,
                    "question_stored": False,
                },
            )
        assert path == "/api/insights" and request.method == "GET"
        blob = crypto.encrypt(
            data_key,
            b'{"stats":{"patterns":[]}}',
            crypto.build_aad("insights", owner, "patterns"),
        )
        return httpx.Response(200, json={"blob": base64.b64encode(blob).decode("ascii")})

    client_type = httpx.Client
    transport = httpx.MockTransport(handle)
    with client_type(base_url="http://localhost", transport=transport) as client:
        monkeypatch.setattr(seed_demo.httpx, "Client", lambda **_options: client)
        monkeypatch.setattr(sys, "argv", ["seed_demo.py", "--long", "--password", "demo-fixture"])
        assert seed_demo.main() == 0

    journal = []
    for entry in submitted:
        blob = base64.b64decode(entry["blob"])
        aad = crypto.build_aad("entry", owner, entry["client_entry_id"])
        journal.append(json.loads(crypto.decrypt(data_key, blob, aad)))
    start = end - timedelta(days=219)
    assert date.fromisoformat(journal[0]["created_at"]) <= start + timedelta(days=1)
    activity_days = [
        date.fromisoformat(row["created_at"]) for row in journal if row.get("tags")
    ]
    worry_days = [
        date.fromisoformat(row["created_at"]) for row in journal if "boxes" in row["text"]
    ]
    assert activity_days and max(activity_days) <= start + timedelta(days=35)
    assert worry_days and max(worry_days) <= start + timedelta(days=28)


def test_load_database_help_explains_the_account_age_precondition(monkeypatch, capsys):
    monkeypatch.setattr(sys, "argv", ["loadtest.py", "--help"])
    with pytest.raises(SystemExit) as stopped:
        asyncio.run(loadtest.main())
    assert stopped.value.code == 0
    help_text = " ".join(capsys.readouterr().out.split())
    assert (
        "Optional SQLAlchemy URL of the API database. Use it to age the synthetic "
        "accounts before seeding entries older than the account creation date."
    ) in help_text


def simulate_load_api(monkeypatch, args, invoke):
    async_client_type = httpx.AsyncClient

    def client(**options):
        return async_client_type(transport=httpx.MockTransport(invoke), **options)

    monkeypatch.setattr(loadtest.httpx, "AsyncClient", client)
    monkeypatch.setattr(sys, "argv", ["loadtest.py", "--users", "1", *args])
    monkeypatch.setenv("LOADTEST_PASSWORD", "load-fixture")


async def test_load_two_days_of_history_only_ages_the_synthetic_account(
    monkeypatch, tmp_path, capsys
):
    from tests.test_full_backend_collection_contracts import account

    owner = "b" * 32
    other = "c" * 32
    target = "sqlite+aiosqlite:///" + str(tmp_path / "fixture.sqlite")
    engine = build_engine(target)
    make_session = build_sessionmaker(engine)
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    async with make_session() as session:
        first, second = account(owner), account(other)
        session.add_all([first, second])
        await session.commit()
        old_other_timestamp = second.created_at
    entries = []

    def handle(request):
        path = request.url.path
        if path == "/api/v1/auth/register":
            return httpx.Response(201, json={"token": "load-session", "user_id": owner})
        assert request.headers["Authorization"] == "Bearer load-session"
        if path == "/api/v1/entries":
            entries.append(date.fromisoformat(json.loads(request.content)["entry_date"]))
            return httpx.Response(201)
        if path == "/api/v1/processing/sessions":
            return httpx.Response(201, json={"session_token": "load-processing"})
        assert path == "/api/v1/insights/recompute"
        return httpx.Response(200, json={"phase": "insight", "analyzer": "brain", "active_days": 2})

    simulate_load_api(
        monkeypatch,
        ["--entries-per-user", "2", "--days-back", "2", "--db-url", target],
        handle,
    )
    try:
        assert await loadtest.main() == 0
        assert len(entries) == 2 and max(entries) - min(entries) == timedelta(days=2)
        async with make_session() as session:
            first, second = await session.get(User, owner), await session.get(User, other)
            assert first.created_at.date() == max(entries) - timedelta(days=4)
            assert second.created_at == old_other_timestamp
        assert "backdated 1 load handles 4 days" in capsys.readouterr().out
    finally:
        await engine.dispose()


@pytest.mark.parametrize("baseline", [False, True])
async def test_load_reports_baseline_recompute_failures_specifically(monkeypatch, capsys, baseline):
    def handle(request):
        path = request.url.path
        if path == "/api/v1/auth/register":
            return httpx.Response(201, json={"token": "load-session", "user_id": "demo-account"})
        if path == "/api/v1/processing/sessions":
            return httpx.Response(201, json={"session_token": "load-processing"})
        assert path == "/api/v1/insights/recompute"
        if baseline:
            return httpx.Response(
                200, json={"phase": "baseline", "analyzer": "none", "active_days": 0}
            )
        return httpx.Response(503, json={"detail": "provider unavailable"})

    simulate_load_api(monkeypatch, ["--entries-per-user", "0"], handle)
    assert await loadtest.main() == 0
    report = capsys.readouterr().out
    assert "recompute: ALL FAILED (1)" in report
    assert ("baseline/no-analyzer recomputes were counted as FAILURES" in report) is baseline
