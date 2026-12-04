#!/usr/bin/env python3
"""Measure registration, login, entry creation and recompute latency and throughput. Use
--users to set the number of synthetic accounts. Measuring the insight phase requires aged
accounts. Use --db-url to age test accounts in a local database or reuse accounts that have
reached the threshold. The probe reports a baseline-only recompute as a failure. Set
LOADTEST_PASSWORD or enter the password at the prompt. Reruns use deterministic salts to
log in to the same synthetic accounts. Non-loopback targets require --yes-prod.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import getpass
import hashlib
import json
import os
import sys
import time
from dataclasses import dataclass, field
from urllib.parse import urlsplit

import httpx

# The client's REAL key schedule (the emulator from tests, trimmed):
# fast test KDF + the real HKDF auth/data split. The server cannot tell.
sys.path.insert(0, ".")


@dataclass
class Stats:
    label: str
    latencies: list[float] = field(default_factory=list)
    failures: int = 0
    elapsed: float = 0.0  # wall seconds for the whole phase (set by phase())

    def record(self, seconds: float, ok: bool) -> None:
        if ok:
            self.latencies.append(seconds)
        else:
            self.failures += 1

    def summary(self) -> str:
        if not self.latencies:
            return f"{self.label}: ALL FAILED ({self.failures})"
        lat = sorted(self.latencies)
        p = lambda q: lat[min(len(lat) - 1, int(q * len(lat)))]  # noqa: E731
        # Divide successful completions by wall time to measure throughput across
        # concurrent requests.
        rate = len(lat) / self.elapsed if self.elapsed > 0 else float("nan")
        return (
            f"{self.label}: n={len(lat)} fail={self.failures} "
            f"p50={p(0.50):.3f}s p95={p(0.95):.3f}s max={lat[-1]:.3f}s "
            f"completion-rate={rate:.2f}/s (wall {self.elapsed:.1f}s)"
        )


def derive(password: str, salt: bytes, user_id: str | None):
    """The client's derivation: PBKDF2 master -> HKDF auth/data keys."""
    from app.security import kdf as k

    master = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, 1000)
    return k.derive_auth_key(master), k.derive_data_key(master)


class LoadUser:
    def __init__(self, client: httpx.AsyncClient, n: int, password: str):
        self.client = client
        self.name = f"load{n}"
        self.password = password
        # Derive a stable salt for each synthetic load account so reruns can authenticate
        # after a registration conflict.
        self.salt = hashlib.sha256(f"mindpattern-loadtest:{self.name}".encode()).digest()[:16]
        self.token: str | None = None
        self.user_id: str | None = None
        self.data_key: bytes | None = None
        # Require the insight phase only when the seeded corpus includes at least 30
        # distinct entry days.
        self.expect_analysis = False
        self.last_recompute_state = "not-run"

    async def register(self) -> bool:
        auth_key, data_key = derive(self.password, self.salt, None)
        self.data_key = data_key
        r = await self.client.post(
            "/api/v1/auth/register",
            json={
                "username": self.name,
                "salt": base64.b64encode(self.salt).decode(),
                "verifier": base64.b64encode(auth_key).decode(),
                "age_attestation": "minimum_age_confirmed_v1",
            },
        )
        if r.status_code == 201:
            self.token = r.json()["token"]
            self.user_id = r.json()["user_id"]
            return True
        if r.status_code == 409:
            # Persistent handles re-register on every run: 409 is the
            # expected answer, and without this login fallback every
            # later call would run with `Bearer None` and measure 401
            # latencies instead of entry/recompute work.
            return await self.login()
        return False

    async def login(self) -> bool:
        auth_key, _ = derive(self.password, self.salt, None)
        r = await self.client.post(
            "/api/v1/auth/login",
            json={
                "username": self.name,
                "verifier": base64.b64encode(auth_key).decode(),
            },
        )
        if r.status_code == 200:
            self.token = r.json()["token"]
            self.user_id = r.json()["user_id"]
            return True
        return False

    async def create_entry(self, day: str, text: str) -> bool:
        from app.security import crypto

        entry_id = f"load-{day}"
        payload = json.dumps({"v": 1, "text": text, "sentiment": None, "created_at": day}).encode()
        blob = crypto.encrypt(
            self.data_key, payload, crypto.build_aad("entry", self.user_id or "", entry_id)
        )
        r = await self.client.post(
            "/api/v1/entries",
            headers={"Authorization": f"Bearer {self.token}"},
            json={
                "client_entry_id": entry_id,
                "blob": base64.b64encode(blob).decode(),
                "entry_date": day,
            },
        )
        return r.status_code in (201, 409)

    async def recompute(self) -> bool:
        r = await self.client.post(
            "/api/v1/processing/sessions",
            headers={"Authorization": f"Bearer {self.token}"},
            json={"data_key": base64.b64encode(self.data_key).decode()},
        )
        if r.status_code != 201:
            return False
        token = r.json()["session_token"]
        r = await self.client.post(
            "/api/v1/insights/recompute",
            headers={"Authorization": f"Bearer {self.token}", "X-Processing-Token": token},
        )
        if r.status_code != 200:
            return False
        # Check that recompute reached the insight phase and ran the analyzer.
        body = r.json()
        self.last_recompute_state = (
            f"phase={body.get('phase')} analyzer={body.get('analyzer')} "
            f"active_days={body.get('active_days')}"
        )
        if self.expect_analysis and (
            body.get("phase") != "insight" or body.get("analyzer") not in ("brain", "llm")
        ):
            return False
        return True


async def phase(client: httpx.AsyncClient, label: str, coros) -> Stats:
    stats = Stats(label)
    started = time.monotonic()

    async def timed(i, coro):
        t0 = time.monotonic()
        try:
            ok = await coro
        except Exception:
            ok = False
        stats.record(time.monotonic() - t0, bool(ok))

    await asyncio.gather(*(timed(i, c) for i, c in enumerate(coros)))
    stats.elapsed = time.monotonic() - started
    print(f"  {stats.summary()}")
    return stats


async def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="http://localhost:8000")
    parser.add_argument(
        "--yes-prod",
        action="store_true",
        help="Explicit confirmation required for NON-loopback --url targets "
        "(2026-09-28 audit hygiene): this probe registers/logs in/floods "
        "real accounts and its scrypt phase alone can saturate a small "
        "server. Loopback targets (localhost/127.0.0.1/::1) run without it.",
    )
    parser.add_argument("--users", type=int, default=20)
    parser.add_argument(
        "--entries-per-user",
        type=int,
        default=32,
        help="entries (on distinct days) seeded per user; >= 30 distinct days "
        "is required for recompute to cross into the insight phase and "
        "measure real analyzer work instead of a baseline no-op "
        "(2026-09-19 audit, H-20)",
    )
    parser.add_argument(
        "--days-back",
        type=int,
        default=35,
        help="entries spread over N days (drives the brain's window size; "
        "keep >= entries-per-user so every entry lands on its own day)",
    )
    parser.add_argument(
        "--db-url",
        default=None,
        help="Optional SQLAlchemy URL of the API database. The entry API "
        "only accepts dates within +/-1 day of account creation (the "
        "threshold-inflation guard), so seeding 30+ distinct PAST days "
        "requires backdating the load handles' created_at — exactly what "
        "scripts/seed_demo.py does for the demo account. Without it, a "
        "fresh database rejects the backdated entries (422) and the "
        "recompute phase measures only the baseline no-op.",
    )
    args = parser.parse_args()

    # Require explicit confirmation before the load probe sends traffic to a non-loopback
    # host.
    host = (urlsplit(args.url).hostname or "").strip("[]").lower()
    loopback = host in ("localhost", "127.0.0.1", "::1")
    if not loopback and not args.yes_prod:
        print(
            f"REFUSING to load-probe non-loopback target {args.url} without --yes-prod: "
            "this tool registers accounts, burns scrypt CPU and drives the full "
            "recompute pipeline against a live server. Re-run with --yes-prod if "
            "that is genuinely the intent.",
            file=sys.stderr,
        )
        return 2

    # Read the password from the environment or a hidden prompt.
    password = os.environ.get("LOADTEST_PASSWORD")
    if not password:
        try:
            password = getpass.getpass("loadtest account password: ")
        except (EOFError, KeyboardInterrupt):
            password = ""
    if not password:
        print("no password given (LOADTEST_PASSWORD or prompt) — refusing to run", file=sys.stderr)
        return 2

    from datetime import date, datetime, timedelta, timezone as tz

    async with httpx.AsyncClient(base_url=args.url, timeout=120) as client:
        print(f"==> load probe against {args.url} ({args.users} users)")
        # Two scrypt phases over the SAME handles: a fresh database
        # answers registration (201); an existing one answers 409 and the
        # login fallback takes over — either way every later phase runs
        # with a real bearer token.
        users = [LoadUser(client, i, password) for i in range(args.users)]
        await phase(client, "register", [u.register() for u in users])
        await phase(client, "login", [u.register() for u in users])
        tokenless = sum(1 for u in users if u.token is None)
        if tokenless:
            print(f"  WARNING: {tokenless}/{len(users)} handles have no token")
            print("  (auth rate limits?): their timings below measure 401s,")
            print("  not real work — raise MINDPATTERN_AUTH_RATE_* on the")
            print("  server for the probe.")

        today = date.today()
        if args.days_back < args.entries_per_user:
            print(
                f"  WARNING: --days-back ({args.days_back}) < --entries-per-user "
                f"({args.entries_per_user}): entry days collide, distinct-day "
                f"count drops below the 30-day threshold and recompute measures "
                f"a baseline no-op. Raise --days-back."
            )
        # One entry per DISTINCT day, spread across the window: the day is
        # computed so different entry indices never collide on the same
        # date when days_back >= entries_per_user. Distinct calendar days
        # are what the 30-day threshold counts.
        days = [
            today - timedelta(days=(e * args.days_back) // max(args.entries_per_user - 1, 1))
            for e in range(args.entries_per_user)
        ]
        distinct_days = len(set(days))
        if distinct_days >= 30 and not args.db_url:
            print(
                f"  NOTE: {distinct_days} distinct entry days require accounts that "
                f"old — pass --db-url to backdate the load handles' created_at "
                f"(seed_demo's mechanism) or the API's +/-1-day backdating "
                f"guard will 422 every entry older than the account."
            )
        if distinct_days < 30:
            print(
                f"  WARNING: only {distinct_days} distinct entry days seeded — "
                f"below the 30-day insight threshold, so the recompute phase "
                f"will exercise the BASELINE path only (no analyzer work). "
                f"Use --entries-per-user 30 --days-back >= 30."
            )

        if args.db_url and distinct_days >= 30:
            from sqlalchemy import update
            from sqlalchemy.ext.asyncio import create_async_engine

            from app.db import build_sessionmaker
            from app.models import User

            engine = create_async_engine(args.db_url)
            Session = build_sessionmaker(engine)
            async with Session() as db:
                for u in users:
                    await db.execute(
                        update(User)
                        .where(User.id == u.user_id)
                        .values(
                            created_at=datetime.now(tz.utc) - timedelta(days=args.days_back + 2)
                        )
                    )
                await db.commit()
            await engine.dispose()
            print(f"  backdated {len(users)} load handles {args.days_back + 2} days")

        jobs = []
        for u in users:
            u.expect_analysis = distinct_days >= 30
            for day in days:
                jobs.append(
                    u.create_entry(
                        day.isoformat(),
                        "a calm load test day with ordinary words about tea and walking",
                    )
                )
        await phase(client, "create-entry", jobs)

        recompute_stats = await phase(client, "recompute", [u.recompute() for u in users])
        from collections import Counter

        states = Counter(u.last_recompute_state for u in users)
        print(f"  recompute outcomes: {dict(states)}")
        if recompute_stats.failures and any(
            "phase=baseline" in s or "analyzer=none" in s for s in states
        ):
            print("  (baseline/no-analyzer recomputes were counted as FAILURES:")
            print("   a 200 without analyzer work is a no-op, not capacity)")

    print("==> done. Compare p95s against the deployment contract: login is")
    print("    scrypt-bound (~4/s ceiling); recompute is brain-bound (~3/s at")
    print("    4 concurrent analyze slots). Sustained saturation of either")
    print("    means it is time for the Redis keystore/counter work.")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
