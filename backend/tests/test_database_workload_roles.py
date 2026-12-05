"""Verify deployed role grants on a fresh private, password-authenticated PostgreSQL instance."""

import asyncio
import hashlib
import json
import os
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
from contextlib import nullcontext
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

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
    from provision_db_roles import API, DUMP, OWNER, RECOVERY

    if "MINDPATTERN_ROLE_TEST_PG_BIN" not in os.environ:
        pytest.skip("requires a private PostgreSQL server and matching client tools")
    server = Path(os.environ["MINDPATTERN_ROLE_TEST_PG_BIN"])
    clients = Path(os.environ.get("MINDPATTERN_ROLE_TEST_CLIENT_BIN", str(server)))
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    directory = tmp_path / "secrets"
    directory.mkdir(mode=0o700)
    credentials = {
        "postgres": "postgres_password",
        API: "postgres_api_password",
        DUMP: "postgres_backup_password",
        OWNER: "postgres_migration_password",
        RECOVERY: "postgres_recovery_password",
    }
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
        dump_secret = directory / credentials[DUMP]
        dump_secret.write_text(passwords["postgres"])
        with pytest.raises(subprocess.CalledProcessError) as refusal:
            job("provision")
        assert (
            refusal.value.stderr.strip()
            == "database workload identities and credentials must be independent"
        )
        dump_secret.write_text(passwords[DUMP])

        sql(f"COMMENT ON ROLE {API} IS 'external administrator'")
        with pytest.raises(subprocess.CalledProcessError) as refusal:
            job("provision")
        assert (
            refusal.value.stderr.strip()
            == f"role {API} exists outside the expected privilege boundary"
        )
        sql(f"COMMENT ON ROLE {API} IS 'Fathom managed role for database mindpattern'")

        sql(f"ALTER TABLE public.users OWNER TO {DUMP}")
        with pytest.raises(subprocess.CalledProcessError) as refusal:
            job("provision")
        assert (
            refusal.value.stderr.strip()
            == "application table has an unmanaged owner; review before upgrade"
        )
        sql(f"ALTER TABLE public.users OWNER TO {OWNER}")
        job("migrate")
        for role in (API, DUMP, OWNER, RECOVERY):
            assert (
                sql(
                    "SELECT NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls) FROM pg_roles WHERE rolname=current_user",
                    user=role,
                )
                == "t"
            )
            marker = sql(
                "SELECT shobj_description(oid,'pg_authid') FROM pg_roles WHERE rolname=current_user",
                user=role,
            )
            assert marker == "Fathom managed role for database mindpattern"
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
            sql(f"REVOKE SELECT ON public.users FROM {DUMP}")
            await asyncio.to_thread(job, "migrate")
            assert (
                sql("SELECT has_table_privilege(current_user,'public.users','SELECT')", user=DUMP)
                == "f"
            )
        job("migrate")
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
        sql(
            f"REVOKE USAGE ON SCHEMA mindpattern_recovery FROM {API}, {DUMP}, {OWNER}, {RECOVERY}; "
            f"REVOKE SELECT ON mindpattern_recovery.quarantine FROM {API}, {DUMP}, {OWNER}, {RECOVERY}; "
            "REVOKE UPDATE (approved_at, evidence_sha256) ON mindpattern_recovery.quarantine "
            f"FROM {RECOVERY}"
        )
        job("provision")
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


@pytest.mark.parametrize("custom", [False, True])
async def test_role_command_uses_deployment_connection_and_secret_mounts(
    tmp_path, monkeypatch, custom
):
    import provision_db_roles as roles

    variables = {
        "MINDPATTERN_DB_SECRETS_DIR": str(tmp_path),
        "POSTGRES_DB": "journal database",
        "PGHOST": "database.internal",
        "PGPORT": "6432",
        "POSTGRES_USER": "bootstrap_owner",
    }
    for name, value in variables.items():
        if custom:
            monkeypatch.setenv(name, value)
        else:
            monkeypatch.delenv(name, raising=False)
    secret = "0" * 32
    configured_directory = tmp_path if custom else Path("/run/secrets")
    connection = AsyncMock()
    connect, read, provision = (
        AsyncMock(return_value=connection),
        Mock(return_value=secret),
        AsyncMock(),
    )
    monkeypatch.setattr(roles.asyncpg, "connect", connect)
    monkeypatch.setattr(roles, "_password", read)
    monkeypatch.setattr(roles, "provision", provision)

    await roles.run("provision")

    read.assert_called_once_with(configured_directory, "postgres_password")
    connect.assert_awaited_once_with(
        host="database.internal" if custom else "db",
        port=6432 if custom else 5432,
        user="bootstrap_owner" if custom else "mindpattern",
        password=secret,
        database="journal database" if custom else "mindpattern",
    )
    provision.assert_awaited_once_with(connection, configured_directory, secret)
    connection.close.assert_awaited_once()


def test_role_cli_refuses_unknown_commands():
    result = subprocess.run(
        [sys.executable, "provision_db_roles.py", "unknown"],
        cwd=BACKEND,
        capture_output=True,
        text=True,
        check=False,
        timeout=10,
    )
    assert result.returncode == 1
    assert result.stderr.strip() == "expected provision, migrate, or migrate-recovery"


def test_role_credential_files_and_quoted_database_names(tmp_path):
    import provision_db_roles as roles

    credential = tmp_path / "postgres_api_password"
    credential.write_text("9" * 31)
    with pytest.raises(ValueError) as failure:
        roles._password(tmp_path, credential.name)
    assert (
        str(failure.value)
        == "postgres_api_password must contain at least 32 hexadecimal characters"
    )
    credential.write_text("9" * 32 + "\n")
    assert roles._password(tmp_path, credential.name) == "9" * 32
    assert roles._identifier('Journal "December"') == '"Journal ""December"""'


@pytest.mark.parametrize(
    ("scenario", "exception", "diagnostic"),
    [
        ("missing-row", ValueError, "restore is incomplete"),
        ("restoring", ValueError, "restore is incomplete"),
        ("unsigned", ValueError, "migration mode does not match the database quarantine state"),
        ("unapproved", ValueError, "migration mode does not match the database quarantine state"),
        ("mode", ValueError, "migration mode does not match the database quarantine state"),
        (
            "locked-restore",
            ValueError,
            "stop the API and concurrent recovery before changing the schema",
        ),
        (
            "locked-install",
            ValueError,
            "stop the API and concurrent recovery before changing the schema",
        ),
        ("subprocess", RuntimeError, "schema migration failed"),
        ("schema", RuntimeError, "deployment schema does not match the release"),
    ],
)
async def test_role_migration_protects_release_and_quarantine_boundaries(
    monkeypatch, scenario, exception, diagnostic
):
    import provision_db_roles as roles

    now = datetime.now(UTC)
    state = {
        "restored_at": None if scenario == "restoring" else now,
        "approved_at": None if scenario in {"unapproved", "locked-restore"} else now,
        "evidence_sha256": None if scenario in {"unsigned", "locked-restore"} else "a" * 64,
    }
    answers = {
        "SELECT EXISTS(SELECT FROM pg_namespace WHERE nspname='mindpattern_recovery')": scenario
        in {"missing-row", "restoring", "unsigned", "unapproved", "mode", "locked-restore"},
        "SELECT pg_try_advisory_xact_lock(727273)": not scenario.startswith("locked"),
        "SELECT to_regclass('public.alembic_version') IS NOT NULL": scenario != "locked-install",
        "SELECT version_num FROM public.alembic_version": "out-of-date",
    }
    connection = SimpleNamespace(
        transaction=nullcontext,
        fetchval=AsyncMock(side_effect=lambda query: answers[query]),
        fetchrow=AsyncMock(return_value=None if scenario == "missing-row" else state),
        execute=AsyncMock(),
    )
    process = SimpleNamespace(wait=AsyncMock(return_value=int(scenario == "subprocess")))
    migrate_child = AsyncMock(return_value=process)
    monkeypatch.setattr(roles.asyncio, "create_subprocess_exec", migrate_child)

    with pytest.raises(exception) as failure:
        if scenario in {"mode", "locked-restore"}:
            await roles.migrate(connection, quarantined=True)
        else:
            await roles.migrate(connection)

    assert str(failure.value) == diagnostic
    connection.execute.assert_not_awaited()
