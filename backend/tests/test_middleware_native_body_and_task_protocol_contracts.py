"""ASGI body replay and constructor task custody remain observable to callers."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.main import _guard_is_healthy
from app.middleware import HardeningMiddleware


async def test_ownership_probe_closes_admission_when_its_two_second_deadline_expires(monkeypatch):
    from app import main

    deadlines, purged = [], []

    async def report_expired(probe, *, timeout):
        probe.close()
        deadlines.append(timeout)
        raise TimeoutError

    monkeypatch.setattr(
        main, "asyncio", SimpleNamespace(wait_for=report_expired, current_task=asyncio.current_task)
    )
    app = SimpleNamespace(
        state=SimpleNamespace(
            guard_healthy=True,
            guard_connection=object(),
            guard_check_lock=asyncio.Lock(),
            key_store=SimpleNamespace(destroy_all=lambda: purged.append(True)),
            request_tasks=set(),
        ),
    )
    assert await _guard_is_healthy(app) is False
    assert app.state.guard_healthy is False
    assert deadlines == [2] and purged == [True]


def test_asgi_downstream_receives_the_original_chunked_body_and_declared_task_custody():
    async def exercise():
        for path in ("/api/v1/echo", "/healthz", "/readyz"):
            tasks = set()
            body = b"a" * 512 + b"b" * 512
            inputs = iter(
                [
                    {"type": "http.request", "body": body[:512], "more_body": True},
                    {"type": "http.request", "body": body[512:], "more_body": False},
                    {"type": "http.disconnect"},
                ]
            )
            sent = []
            observed = []

            async def receive():
                return next(inputs, {"type": "http.disconnect"})

            async def send(message):
                sent.append(message)

            async def downstream(scope, receive, send):
                observed.append(asyncio.current_task() in tasks)
                chunks = []
                for _ in range(3):
                    message = await receive()
                    if message["type"] == "http.disconnect":
                        break
                    chunks.append(message["body"])
                await send({"type": "http.response.start", "status": 200, "headers": []})
                await send({"type": "http.response.body", "body": b"".join(chunks)})

            middleware = HardeningMiddleware(downstream, max_body_bytes=1024, request_tasks=tasks)
            await middleware(
                {
                    "type": "http",
                    "method": "POST",
                    "path": path,
                    "headers": [(b"transfer-encoding", b"CHUNKED")],
                    "client": ("127.0.0.1", 443),
                    "state": {},
                },
                receive,
                send,
            )
            assert sent[0]["status"] == 200
            assert sent[1]["body"] == body
            assert observed == [path not in {"/healthz", "/readyz"}]
            assert not tasks

    asyncio.run(exercise())


def test_valid_decimal_framing_delivers_zero_and_nine_digit_request_bodies():
    async def exercise():
        for length in (b"0", b"9", b"0009"):
            body = b"a" * int(length)
            sent = []
            inputs = iter([{"type": "http.request", "body": body, "more_body": False}])

            async def receive():
                return next(inputs, {"type": "http.disconnect"})

            async def send(message):
                sent.append(message)

            async def downstream(scope, receive, send):
                received = await receive()
                await send({"type": "http.response.start", "status": 200, "headers": []})
                await send({"type": "http.response.body", "body": received["body"]})

            middleware = HardeningMiddleware(downstream, max_body_bytes=1024)
            await middleware(
                {
                    "type": "http",
                    "method": "POST",
                    "path": "/api/v1/echo",
                    "headers": [(b"content-length", length)],
                    "client": ("127.0.0.1", 443),
                    "state": {},
                },
                receive,
                send,
            )
            assert sent[0]["status"] == 200
            assert sent[1]["body"] == body

    asyncio.run(exercise())


@pytest.mark.parametrize("probe_error", [False, True])
async def test_lost_database_guard_closes_admission_and_cancels_existing_work(probe_error, caplog):
    downstream_paths = []
    destroyed = []
    running = asyncio.create_task(asyncio.Event().wait())
    connection = SimpleNamespace(
        exec_driver_sql=AsyncMock(
            return_value=SimpleNamespace(scalar=lambda: False),
            side_effect=OSError("owned database probe interrupted") if probe_error else None,
        ),
        commit=AsyncMock(),
    )
    key_store = SimpleNamespace(destroy_all=lambda: destroyed.append(True))
    state = SimpleNamespace(
        guard_healthy=True,
        guard_connection=connection,
        guard_check_lock=asyncio.Lock(),
        key_store=key_store,
        request_tasks={running, asyncio.current_task()},
    )

    async def guard_check():
        healthy = await _guard_is_healthy(SimpleNamespace(state=state))
        assert healthy is False
        return healthy

    async def downstream(scope, receive, send):
        downstream_paths.append(scope["path"])
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok"})

    middleware = HardeningMiddleware(downstream, max_body_bytes=1024, guard_check=guard_check)

    async def get(path):
        sent = []

        async def receive():
            if path != "/healthz":
                pytest.fail("refused requests do not read a request body")
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(message):
            sent.append(message)

        await middleware(
            {
                "type": "http",
                "method": "GET",
                "path": path,
                "headers": [],
                "client": ("127.0.0.1", 443),
            },
            receive,
            send,
        )
        return sent[0]["status"], sent[1]["body"]

    try:
        status, body = await get("/api/v1/meta")
        assert status == 503
        assert json.loads(body)["code"] == "service_unavailable"
        assert destroyed == [True]
        assert "cross-host ownership lost; admission is closed until restart" in caplog.messages
        await asyncio.sleep(0)
        assert running.cancelled()
        assert await get("/healthz") == (200, b"ok")
        assert downstream_paths == ["/healthz"]
    finally:
        running.cancel()
        await asyncio.gather(running, return_exceptions=True)
