"""One-shot provisioning and migrations for the dedicated production PostgreSQL database."""

import asyncio
import base64
import hashlib
import hmac
import os
import re
import sys
from pathlib import Path

import asyncpg

from app.db import SCHEMA_HEAD
from app.models import Base

API = "mindpattern_api"
DUMP = "mindpattern_backup"
OWNER = "mindpattern_migrator"
RECOVERY = "mindpattern_recovery_operator"
CREDENTIALS = {
    API: "postgres_api_password",
    DUMP: "postgres_backup_password",
    OWNER: "postgres_migration_password",
    RECOVERY: "postgres_recovery_password",
}
APP_TABLES = sorted(Base.metadata.tables)
QUARANTINE = "mindpattern_recovery.quarantine"


def _identifier(value):
    return '"' + value.replace('"', '""') + '"'


def _password(directory, name):
    password = (directory / name).read_text().strip()
    if not re.fullmatch(r"[A-Fa-f0-9]{32,}", password):
        raise ValueError(f"{name} must contain at least 32 hexadecimal characters")
    return password


def _verifier(password):
    # Only the SCRAM verifier enters SQL text. PostgreSQL wire authentication
    # still uses the separately mounted password when opening the connection.
    salt = os.urandom(16)
    salted = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, 4096)
    client = hmac.digest(salted, b"Client Key", "sha256")
    server = hmac.digest(salted, b"Server Key", "sha256")

    def encode(blob):
        return base64.b64encode(blob).decode("ascii")

    return f"SCRAM-SHA-256$4096:{encode(salt)}${encode(hashlib.sha256(client).digest())}:{encode(server)}"


async def _existing_tables(connection):
    return await connection.fetch(
        """SELECT c.relname, pg_get_userbyid(c.relowner) AS owner
           FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
           WHERE n.nspname='public' AND c.relkind IN ('r','p')
             AND c.relname=ANY($1::text[]) ORDER BY c.relname""",
        [*APP_TABLES, "alembic_version"],
    )


async def provision(connection, directory, bootstrap_password):
    admin, db = await connection.fetchrow("SELECT current_user, current_database()")
    passwords = {role: _password(directory, name) for role, name in CREDENTIALS.items()}
    if admin in CREDENTIALS or len(set([bootstrap_password, *passwords.values()])) != 5:
        raise ValueError("database workload identities and credentials must be independent")
    marker = f"Fathom managed role for database {db}"
    async with connection.transaction():
        await connection.execute("SELECT pg_advisory_xact_lock(727274)")
        for role, password in passwords.items():
            description = await connection.fetchrow(
                """SELECT r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication,
                          r.rolbypassrls, shobj_description(r.oid, 'pg_authid') AS marker,
                          EXISTS (SELECT FROM pg_auth_members m WHERE m.member=r.oid) AS member
                   FROM pg_roles r WHERE rolname=$1""",
                role,
            )
            if description is None:
                await connection.execute(f"CREATE ROLE {role} LOGIN")
                # quote_literal is produced by PostgreSQL from a bound value.
                literal = await connection.fetchval("SELECT quote_literal($1::text)", marker)
                await connection.execute(f"COMMENT ON ROLE {role} IS {literal}")
            elif description["marker"] != marker or any(
                description[k]
                for k in (
                    "rolsuper",
                    "rolcreatedb",
                    "rolcreaterole",
                    "rolreplication",
                    "rolbypassrls",
                    "member",
                )
            ):
                raise ValueError(f"role {role} exists outside the expected privilege boundary")
            verifier = _verifier(password)
            await connection.execute(
                f"ALTER ROLE {role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE "
                f"NOREPLICATION NOBYPASSRLS PASSWORD '{verifier}'"
            )
        await connection.execute(
            f"REVOKE CREATE, TEMPORARY ON DATABASE {_identifier(db)} FROM PUBLIC"
        )
        await connection.execute(
            f"GRANT CONNECT ON DATABASE {_identifier(db)} TO {API}, {DUMP}, {OWNER}, {RECOVERY}"
        )
        await connection.execute("REVOKE CREATE ON SCHEMA public FROM PUBLIC")
        await connection.execute(f"GRANT CREATE, USAGE ON SCHEMA public TO {OWNER}")
        await connection.execute(f"GRANT USAGE ON SCHEMA public TO {API}, {DUMP}, {RECOVERY}")
        for row in await _existing_tables(connection):
            if row["owner"] == admin:
                name = _identifier(row["relname"])
                await connection.execute(f"ALTER TABLE public.{name} OWNER TO {OWNER}")
            elif row["owner"] != OWNER:
                raise ValueError("application table has an unmanaged owner; review before upgrade")
        if await connection.fetchval("SELECT to_regclass($1) IS NOT NULL", QUARANTINE):
            await grant_quarantine_access(connection)


async def grant_quarantine_access(connection):
    await connection.execute(
        f"GRANT USAGE ON SCHEMA mindpattern_recovery TO {API}, {DUMP}, {OWNER}, {RECOVERY}; "
        f"GRANT SELECT ON {QUARANTINE} TO {API}, {DUMP}, {OWNER}, {RECOVERY}; "
        f"GRANT UPDATE (approved_at, evidence_sha256) ON {QUARANTINE} TO {RECOVERY}"
    )


async def migrate(connection, *, quarantined=False):
    async with connection.transaction():
        present = await connection.fetchval(
            "SELECT EXISTS(SELECT FROM pg_namespace WHERE nspname='mindpattern_recovery')"
        )
        pending = False
        if present:
            state = await connection.fetchrow(
                f"SELECT restored_at, approved_at, evidence_sha256 FROM {QUARANTINE} WHERE id=1"
            )
            if not state or state["restored_at"] is None:
                raise ValueError("restore is incomplete")
            pending = state["approved_at"] is None or state["evidence_sha256"] is None
        if pending != quarantined:
            raise ValueError("migration mode does not match the database quarantine state")
        # An unchanged Compose deployment can rerun completed one-shot jobs
        # while the prior API still owns the service lock. Existing grants
        # already serve that release. A real upgrade requires a quiet database.
        owns_database = await connection.fetchval("SELECT pg_try_advisory_xact_lock(727273)")
        if owns_database:
            process = await asyncio.create_subprocess_exec(
                sys.executable, "-m", "alembic", "upgrade", "head"
            )
            if await process.wait() != 0:
                raise RuntimeError("schema migration failed")
        elif quarantined or not await connection.fetchval(
            "SELECT to_regclass('public.alembic_version') IS NOT NULL"
        ):
            raise ValueError("stop the API and concurrent recovery before changing the schema")
        if (
            await connection.fetchval("SELECT version_num FROM public.alembic_version")
            != SCHEMA_HEAD
        ):
            raise RuntimeError("deployment schema does not match the release")
        if not owns_database:
            return
        await connection.execute("SET LOCAL lock_timeout = '15s'")
        for table in APP_TABLES:
            name = _identifier(table)
            await connection.execute(
                f"REVOKE ALL ON public.{name} FROM PUBLIC, {API}, {DUMP}, {RECOVERY}"
            )
            await connection.execute(
                f"GRANT SELECT, INSERT, UPDATE, DELETE ON public.{name} TO {API}, {RECOVERY}"
            )
            await connection.execute(f"GRANT SELECT ON public.{name} TO {DUMP}")
        await connection.execute(
            f"REVOKE ALL ON public.alembic_version FROM PUBLIC, {API}, {DUMP}, {RECOVERY}"
        )
        await connection.execute(
            f"GRANT SELECT ON public.alembic_version TO {API}, {DUMP}, {RECOVERY}"
        )
        for seq in await connection.fetch(
            """SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
               WHERE n.nspname='public' AND c.relkind='S' AND pg_get_userbyid(c.relowner)=current_user"""
        ):
            name = _identifier(seq["relname"])
            await connection.execute(
                f"REVOKE ALL ON SEQUENCE public.{name} FROM PUBLIC, {API}, {DUMP}, {RECOVERY}"
            )
            await connection.execute(
                f"GRANT USAGE, SELECT ON SEQUENCE public.{name} TO {API}, {RECOVERY}"
            )
            await connection.execute(f"GRANT SELECT ON SEQUENCE public.{name} TO {DUMP}")


async def run(action):
    directory = Path(os.environ.get("MINDPATTERN_DB_SECRETS_DIR", "/run/secrets"))
    db = os.environ.get("POSTGRES_DB", "mindpattern")
    host = os.environ.get("PGHOST", "db")
    port = int(os.environ.get("PGPORT", "5432"))
    user = os.environ.get("POSTGRES_USER", "mindpattern") if action == "provision" else OWNER
    password = _password(
        directory, "postgres_password" if action == "provision" else CREDENTIALS[OWNER]
    )
    connection = await asyncpg.connect(
        host=host, port=port, user=user, password=password, database=db
    )
    try:
        if action == "provision":
            await provision(connection, directory, password)
        else:
            from sqlalchemy.engine import URL

            os.environ["MINDPATTERN_DB_URL"] = URL.create(
                "postgresql+asyncpg",
                username=user,
                password=password,
                host=host,
                port=port,
                database=db,
            ).render_as_string(hide_password=False)
            await migrate(connection, quarantined=action == "migrate-recovery")
    finally:
        await connection.close()


if __name__ == "__main__":
    command = sys.argv[1:] or [""]
    if command not in (["provision"], ["migrate"], ["migrate-recovery"]):
        sys.exit("expected provision, migrate, or migrate-recovery")
    try:
        asyncio.run(run(command[0]))
    except (ValueError, RuntimeError) as exc:
        sys.exit(str(exc))
