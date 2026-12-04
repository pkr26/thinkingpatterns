"""Verify deployed role grants on a fresh private, password-authenticated PostgreSQL instance."""

import hashlib
import json
import os
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
from datetime import UTC, datetime
from pathlib import Path

import pytest
from httpx import ASGITransport, AsyncClient

from app.db import build_engine
from app.recovery import RecoveryRefusal, require_recovery_approval
from tests.conftest import _running_app
from tests.helpers import ClientEmulator

BACKEND = Path(__file__).resolve().parents[1]


async def test_postgres_workload_logins_migration_backup_and_quarantine(
    tmp_path, settings, monkeypatch
):
    from app import config
    from app.recovery import _offline_recovery
    from provision_db_roles import API, CREDENTIALS, DUMP, OWNER, RECOVERY

    if "MINDPATTERN_ROLE_TEST_PG_BIN" not in os.environ:
        pytest.skip("requires a private PostgreSQL server and matching client tools")
    server = Path(os.environ["MINDPATTERN_ROLE_TEST_PG_BIN"])
    clients = Path(os.environ.get("MINDPATTERN_ROLE_TEST_CLIENT_BIN", str(server)))
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    directory = tmp_path / "secrets"
    directory.mkdir(mode=0o700)
    credentials = {"postgres": "postgres_password", **CREDENTIALS}
    passwords = {role: secrets.token_hex(32) for role in credentials}
    for role, filename in credentials.items():
        (directory / filename).write_text(passwords[role])
    data = tmp_path / "pgdata"
    # Unix socket paths have a short OS limit even when pytest's tmp_path is deep.
    temporary_socket = Path(tempfile.mkdtemp(prefix="fathom-role-", dir="/tmp"))
    base = {
        **os.environ,
        "PGHOST": "127.0.0.1",
        "PGPORT": str(port),
        "PGDATABASE": "mindpattern",
        "MINDPATTERN_DB_SECRETS_DIR": str(directory),
        "POSTGRES_USER": "postgres",
        "POSTGRES_DB": "mindpattern",
    }

    def invoke(command, *, user="postgres", input=None, database="mindpattern"):
        return subprocess.run(
            command,
            input=input,
            text=True,
            cwd=BACKEND,
            check=True,
            capture_output=True,
            timeout=75,
            env={**base, "PGDATABASE": database, "PGUSER": user, "PGPASSWORD": passwords[user]},
        ).stdout.strip()

    def sql(query, *, user="postgres", database="mindpattern"):
        return invoke(
            [clients / "psql", "-XAtq", "-v", "ON_ERROR_STOP=1"],
            user=user,
            input=query,
            database=database,
        )

    def job(action):
        return invoke([sys.executable, "provision_db_roles.py", action])

    def url(user):
        return f"postgresql+asyncpg://{user}:{passwords[user]}@127.0.0.1:{port}/mindpattern"

    started = False
    try:
        invoke(
            [
                server / "initdb",
                "-D",
                data,
                "-U",
                "postgres",
                "-A",
                "scram-sha-256",
                "--pwfile",
                directory / "postgres_password",
                "--no-locale",
            ]
        )
        invoke(
            [
                server / "pg_ctl",
                "-D",
                data,
                "-l",
                tmp_path / "pg.log",
                "-o",
                f"-p {port} -k {temporary_socket} -c listen_addresses=127.0.0.1",
                "-w",
                "start",
            ]
        )
        started = True
        sql("CREATE DATABASE mindpattern", database="postgres")
        # Adopt an installation whose schema and existing rows are owned by
        # yesterday's bootstrap administrator, then advance its migration head.
        subprocess.run(
            [sys.executable, "-m", "alembic", "upgrade", "b8f2c4a6d9e1"],
            check=True,
            cwd=BACKEND,
            capture_output=True,
            timeout=75,
            env={**base, "MINDPATTERN_DB_URL": url("postgres")},
        )
        job("provision")
        job("provision")
        job("migrate")
        for role in CREDENTIALS:
            assert (
                sql(
                    "SELECT NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls) FROM pg_roles WHERE rolname=current_user",
                    user=role,
                )
                == "t"
            )
        assert (
            sql("SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid='public.users'::regclass")
            == OWNER
        )
        assert sql("SELECT has_schema_privilege(current_user,'public','CREATE')", user=API) == "f"
        assert (
            sql(
                "SELECT has_table_privilege(current_user,'public.alembic_version','UPDATE')",
                user=API,
            )
            == "f"
        )
        assert (
            sql(
                "SELECT has_table_privilege(current_user,'public.users','SELECT'),has_table_privilege(current_user,'public.users','UPDATE')",
                user=DUMP,
            )
            == "t|f"
        )
        settings.database_url = url(API)
        settings.audio_enabled = False
        journal = tmp_path / "audit.journal"
        journal.touch(mode=0o600)
        settings.audit_journal_path = str(journal)
        settings.audit_mac_secret_explicit = secrets.token_hex(32)
        async with _running_app(settings, monkeypatch) as app:
            async with AsyncClient(
                transport=ASGITransport(app=app), base_url="http://test"
            ) as client:
                account = ClientEmulator("role-contract-synthetic", "synthetic password")
                await account.register(client)
                assert (await client.get("/readyz")).status_code == 200
        archive = tmp_path / "synthetic.dump"
        invoke(
            [clients / "pg_dump", "-Fc", "--exclude-schema=mindpattern_recovery", "-f", archive],
            user=DUMP,
        )
        assert "TABLE DATA public users" in invoke([clients / "pg_restore", "-l", archive])
        archive_hash = hashlib.sha256(archive.read_bytes()).hexdigest()
        sql("DROP DATABASE mindpattern; CREATE DATABASE mindpattern", database="postgres")
        job("provision")
        invoke(
            [
                clients / "psql",
                "-Xq",
                "-v",
                "ON_ERROR_STOP=1",
                "-v",
                "archive_name=mindpattern-20260101T000000Z.dump.enc",
                "-v",
                "archive_sha256=" + archive_hash,
                "-v",
                "snapshot_started=1767225600",
                "-f",
                BACKEND.parent / "backup/recovery_stage.sql",
            ]
        )
        for role in (API, DUMP, OWNER, RECOVERY):
            expected = "t" if role == RECOVERY else "f"
            assert (
                sql(
                    "SELECT has_column_privilege(current_user,'mindpattern_recovery.quarantine','approved_at','UPDATE')",
                    user=role,
                )
                == expected
            )
            assert (
                sql(
                    "SELECT approved_at IS NULL FROM mindpattern_recovery.quarantine WHERE id=1",
                    user=role,
                )
                == "t"
            )
        engine = build_engine(url(API))
        try:
            async with engine.connect() as connection:
                with pytest.raises(RecoveryRefusal, match="quarantined"):
                    await require_recovery_approval(connection)
        finally:
            await engine.dispose()
        invoke(
            [
                clients / "pg_restore",
                "--no-owner",
                "--no-acl",
                "--role",
                OWNER,
                "--single-transaction",
                "--exit-on-error",
                "--dbname",
                "mindpattern",
                archive,
            ]
        )
        sql("UPDATE mindpattern_recovery.quarantine SET restored_at=clock_timestamp() WHERE id=1")
        job("migrate-recovery")
        assert sql("SELECT count(*) FROM users", user=API) == "1"
        assert sql("SELECT count(*) FROM users", user=DUMP) == "1"
        assert (
            sql("SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid='public.users'::regclass")
            == OWNER
        )
        evidence = tmp_path / "evidence"
        evidence.mkdir()

        def record(name, body):
            value = json.dumps(body).encode()
            (evidence / (name + ".json")).write_bytes(value)
            return hashlib.sha256(value).hexdigest()

        erasures_hash = record(
            "erasures",
            {
                "source": "synthetic event ledger",
                "erased_owner_ids": [],
                "covered_from": "1970-01-01T00:00:00Z",
                "covered_through": datetime.now(UTC).isoformat(),
            },
        )
        audio_hash = record(
            "audio", {"source": "synthetic inventory", "scope": "disabled", "attachments": {}}
        )
        record(
            "review",
            {
                "archive_sha256": archive_hash,
                "erasures_sha256": erasures_hash,
                "audio_sha256": audio_hash,
                "audit_journal_sha256": hashlib.sha256(journal.read_bytes()).hexdigest(),
                "audit_checkpoint_reference": "synthetic independent checkpoint",
                "credentials_and_sharing_reference": "synthetic review",
                "operator": "test operator",
            },
        )
        settings.database_url = url(RECOVERY)
        monkeypatch.setattr(config, "settings", settings)
        await _offline_recovery("reconcile", evidence)
        await _offline_recovery("approve", evidence)
        assert (
            sql(
                "SELECT approved_at IS NOT NULL FROM mindpattern_recovery.quarantine WHERE id=1",
                user=DUMP,
            )
            == "t"
        )
        engine = build_engine(url(API))
        try:
            async with engine.connect() as connection:
                await require_recovery_approval(connection)
        finally:
            await engine.dispose()
    finally:
        if started:
            invoke([server / "pg_ctl", "-D", data, "-m", "immediate", "-w", "stop"])
        shutil.rmtree(temporary_socket)
