"""Synthetic remote backup and quarantined recovery contracts."""

import hashlib
import json
import os
import shutil
import subprocess
import sys
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
BACKEND = ROOT / "backend"
FRESHNESS = ROOT / "deploy/backup-offsite/check-freshness.sh"


def _epoch_name(age):
    stamp = (datetime.now(UTC) - timedelta(seconds=age)).strftime("%Y%m%dT%H%M%SZ")
    return f"mindpattern-{stamp}.dump.enc"


def _freshness(tmp_path, monkeypatch, *, listing, copy_ok="1", max_age="100", list_ok=True):
    command = tmp_path / "rclone"
    command.write_text('#!/bin/sh\nprintf "%s" "$FAKE_REMOTE_LIST"\nexit "$FAKE_REMOTE_STATUS"\n')
    command.chmod(0o700)
    monkeypatch.setenv("PATH", f"{tmp_path}{os.pathsep}{os.environ['PATH']}")
    monkeypatch.setenv("FAKE_REMOTE_LIST", listing)
    monkeypatch.setenv("FAKE_REMOTE_STATUS", "0" if list_ok else "1")
    monkeypatch.setenv("BACKUP_OFFSITE_REMOTE", "synthetic:backups")
    monkeypatch.setenv("BACKUP_OFFSITE_MAX_AGE_SECONDS", max_age)
    report = tmp_path / "status.prom"
    monkeypatch.setenv("BACKUP_OFFSITE_REPORT", str(report))
    result = subprocess.run(["sh", str(FRESHNESS), copy_ok], capture_output=True, timeout=10)
    health = subprocess.run(["sh", str(FRESHNESS), "--health"], timeout=10)
    metrics = {name: int(value) for name, value in map(str.split, report.read_text().splitlines())}
    return result.returncode, health.returncode, metrics


def test_offsite_freshness_uses_newest_complete_pair(tmp_path, monkeypatch):
    complete = _epoch_name(20)
    orphan = _epoch_name(10)
    empty = _epoch_name(5)
    malformed_sidecar = _epoch_name(3)
    listing = f"""1000|{complete}
45|{complete}.hmac
1000|{orphan}
0|{empty}
45|{empty}.hmac
1000|{malformed_sidecar}
3|{malformed_sidecar}.hmac
"""
    status, health, metrics = _freshness(tmp_path, monkeypatch, listing=listing)
    epoch = datetime.strptime(complete, "mindpattern-%Y%m%dT%H%M%SZ.dump.enc").replace(tzinfo=UTC)
    assert status == health == 0
    assert metrics["mindpattern_offsite_backup_probe_ok"] == 1
    assert metrics["mindpattern_offsite_backup_timestamp_seconds"] == int(epoch.timestamp())


@pytest.mark.parametrize("case", ["stale", "future", "copy", "listing", "absent"])
def test_offsite_freshness_reports_stale_or_failed_remote_copy(tmp_path, monkeypatch, case):
    name = _epoch_name({"stale": 120, "future": -120}.get(case, 20))
    listing = "" if case == "absent" else f"1000|{name}\n45|{name}.hmac\n"
    status, health, metrics = _freshness(
        tmp_path,
        monkeypatch,
        listing=listing,
        copy_ok="0" if case == "copy" else "1",
        list_ok=case != "listing",
    )
    assert status == health == 1
    assert metrics["mindpattern_offsite_backup_probe_ok"] == 0
    assert metrics["mindpattern_offsite_backup_listing_ok"] == int(case != "listing")
    assert metrics["mindpattern_offsite_backup_copy_ok"] == int(case != "copy")


def test_offsite_report_publishes_failure_when_worker_is_unreachable(tmp_path, monkeypatch):
    docker = tmp_path / "docker"
    docker.write_text("#!/bin/sh\nexit 1\n")
    docker.chmod(0o700)
    monkeypatch.setenv("PATH", f"{tmp_path}{os.pathsep}{os.environ['PATH']}")
    monkeypatch.setenv("BACKUP_TEXTFILE_DIR", str(tmp_path))
    result = subprocess.run(
        ["sh", str(ROOT / "deploy/monitoring/check-offsite-backup-freshness.sh")],
        timeout=10,
    )
    assert result.returncode == 1
    report = tmp_path / "mindpattern_offsite_backup.prom"
    assert report.read_text() == "mindpattern_offsite_backup_probe_ok 0\n"


def test_decrypt_binds_plaintext_to_quarantined_archive_identity(tmp_path):
    script = ROOT / "backup/backup_mac.py"
    archive = tmp_path / "opaque-backup.dump.enc"
    env = {**os.environ, "BACKUP_KEY": "synthetic-recovery-test-key"}
    content = b"synthetic backup stream"
    subprocess.run(
        [sys.executable, str(script), "encrypt", str(archive), f"{archive}.hmac"],
        input=content,
        env=env,
        capture_output=True,
        timeout=10,
        check=True,
    )
    command = [sys.executable, str(script), "decrypt", str(archive)]
    refusal = subprocess.run(
        command,
        env={**env, "BACKUP_EXPECTED_SHA256": "0" * 64},
        capture_output=True,
        timeout=10,
    )
    assert refusal.returncode == 1
    assert refusal.stdout == b""
    assert b"differs from the quarantined archive" in refusal.stderr
    approved = subprocess.run(
        command,
        env={**env, "BACKUP_EXPECTED_SHA256": hashlib.sha256(archive.read_bytes()).hexdigest()},
        capture_output=True,
        timeout=10,
        check=True,
    )
    assert approved.stdout == content


def test_remote_restore_rehearsal_needs_no_source_database(tmp_path, monkeypatch):
    docker = tmp_path / "docker"
    docker.write_text(
        f"#!{sys.executable}\n"
        r"""import pathlib, re, sys
args = sys.argv[1:]
if args[0] == 'compose':
    if 'exec' in args or 'up' in args or '--no-deps' not in args and 'backup-offsite' not in args:
        raise SystemExit('a source service was contacted')
    if 'backup-offsite' in args:
        dest = pathlib.Path(args[args.index('-v') + 1].split(':')[0])
        archive = dest / 'mindpattern-20200101T000000Z.dump.enc'
        archive.write_bytes(b'ciphertext')
        archive.with_suffix('.enc.hmac').write_bytes(b'tag')
    elif 'pg_restore' not in args[-1]:
        sys.stdout.write('fake archive stream')
elif args[0] == 'exec':
    if 'pg_restore' in args:
        sys.stdin.read()
    if 'psql' in args:
        query = args[-1]
        if match := re.search(r'public\.(\w+)', query):
            print(match.group(1))
        elif 'version_num' in query:
            print('revision')
        else:
            print('1')
"""
    )
    docker.chmod(0o700)
    monkeypatch.setenv("PATH", f"{tmp_path}{os.pathsep}{os.environ['PATH']}")
    result = subprocess.run(
        ["bash", str(BACKEND / "scripts/rehearse_restore.sh"), "--remote"],
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert result.returncode == 0, result.stderr
    assert "users: restored=1" in result.stdout
    assert "REMOTE RESTORE REHEARSAL PASSED" in result.stdout


def _evidence(
    directory, archive_hash, owner, journal, attachments, *, covered_from=None, receipt=None
):
    erasures = {
        "source": "synthetic independent deletion record",
        "covered_from": (covered_from or datetime.now(UTC) - timedelta(days=1)).isoformat(),
        "covered_through": datetime.now(UTC).isoformat(),
        "erased_owner_ids": [owner],
    }
    if receipt is not None:
        erasures["deletion_receipts"] = [receipt]
    files = {
        "erasures": erasures,
        "audio": {
            "source": "synthetic independent inventory",
            "scope": "verified",
            "attachments": attachments,
        },
    }
    review = {
        "archive_sha256": archive_hash,
        "audit_journal_sha256": hashlib.sha256(journal.read_bytes()).hexdigest(),
        "audit_checkpoint_reference": "synthetic independent audit snapshot",
        "credentials_and_sharing_reference": "synthetic independent credential and sharing evidence",
        "operator": "synthetic operator",
    }
    for name, data in files.items():
        content = json.dumps(data).encode()
        (directory / f"{name}.json").write_bytes(content)
        review[f"{name}_sha256"] = hashlib.sha256(content).hexdigest()
    (directory / "review.json").write_text(json.dumps(review))


@pytest.mark.asyncio
async def test_quarantine_blocks_until_verified_reconciliation(tmp_path, monkeypatch):
    from sqlalchemy import select, text
    from sqlalchemy.engine import make_url

    url = os.environ.get("OPS_RECOVERY_TEST_DB_URL")
    psql, dump, restore = (shutil.which(command) for command in ("psql", "pg_dump", "pg_restore"))
    if not url or not psql or not dump or not restore:
        pytest.skip("disposable OPS_RECOVERY_TEST_DB_URL and PostgreSQL CLI tools are required")
    parsed_url = make_url(url)
    assert parsed_url.get_backend_name() == "postgresql"
    assert parsed_url.host in {"localhost", "127.0.0.1"}
    assert parsed_url.database == "mindpattern_ops_recovery_test"
    monkeypatch.setenv("MINDPATTERN_ENV", "development")
    monkeypatch.syspath_prepend(str(BACKEND))
    from app import config, recovery
    from app.api._audit import append_access_log, flush_audit_journal
    from app.db import SCHEMA_HEAD, build_engine, build_sessionmaker, init_models
    from app.main import create_app
    from app.models import AccountDeletionTombstone, AudioAttachment, User
    from app.security.deletion_tombstone import new_deletion_tombstone
    from app.services.audio_store import LocalAudioStore, new_storage_key, storage_locator

    engine = build_engine(url)
    archive = _epoch_name(60)
    owner = "b" * 32
    retained_owner = "c" * 32
    attachment = "d" * 32
    recording = b"synthetic opaque recording"
    retained = {attachment: hashlib.sha256(recording).hexdigest()}
    journal = tmp_path / "audit.log"
    journal.write_bytes(b"")
    audio_root = tmp_path / "audio"
    settings = replace(
        config.settings,
        database_url=url,
        audio_enabled=True,
        audio_local_dir=str(audio_root),
        audit_journal_path=str(journal),
    )
    monkeypatch.setattr(config, "settings", settings)
    psql_url = parsed_url.set(drivername="postgresql").render_as_string(hide_password=False)
    snapshot = tmp_path / archive

    async def clear_public():
        async with engine.begin() as connection:
            await connection.execute(text("DROP SCHEMA public CASCADE"))
            await connection.execute(text("CREATE SCHEMA public"))

    try:
        async with engine.connect() as connection:
            await recovery.require_recovery_approval(connection)
        await init_models(engine)
        async with engine.begin() as connection:
            await connection.execute(text("CREATE TABLE alembic_version (version_num text)"))
            await connection.execute(
                text("INSERT INTO alembic_version VALUES (:revision)"), {"revision": SCHEMA_HEAD}
            )
        store = LocalAudioStore(str(audio_root))
        storage_key = new_storage_key(retained_owner)
        await store.put(storage_key, recording)
        async with build_sessionmaker(engine)() as session:
            for user in (owner, retained_owner):
                session.add(
                    User(
                        id=user,
                        username=f"synthetic-{user[0]}",
                        salt="synthetic-salt",
                        verifier=b"x" * 32,
                        scrypt_salt=b"y" * 16,
                    )
                )
            await session.flush()
            session.add(
                AudioAttachment(
                    id=attachment,
                    user_id=retained_owner,
                    client_entry_id="synthetic-entry",
                    backend="local",
                    storage_key=storage_key,
                    storage_locator=storage_locator(store),
                    size_bytes=len(recording),
                    mime_type="audio/mp4",
                    duration_seconds=1,
                    expires_at=datetime.now(UTC) + timedelta(days=10),
                )
            )
            await append_access_log(
                session,
                actor_id=retained_owner,
                actor_role="user",
                user_id=retained_owner,
                action="synthetic_recovery_receipt",
                mac_keys=settings.audit_mac_keyring,
                current_mac_key_version=settings.audit_mac_key_version,
                allow_new_chain=True,
            )
            await session.commit()
            assert await flush_audit_journal(session, str(journal)) == 1
        journal_bytes = journal.read_bytes()
        subprocess.run(
            [dump, psql_url, "-Fc", "-f", str(snapshot)],
            check=True,
            capture_output=True,
            timeout=10,
        )
        archive_hash = hashlib.sha256(snapshot.read_bytes()).hexdigest()
        await clear_public()
        subprocess.run(
            [
                psql,
                psql_url,
                "-X",
                "-v",
                "ON_ERROR_STOP=1",
                "-v",
                f"archive_name={archive}",
                "-v",
                f"archive_sha256={archive_hash}",
                "-f",
                str(ROOT / "backup/recovery_stage.sql"),
            ],
            check=True,
            capture_output=True,
            timeout=10,
        )
        with pytest.raises(recovery.RecoveryRefusal, match="quarantined"):
            await recovery._offline_recovery("check", None)
        application = create_app(settings)
        with pytest.raises(recovery.RecoveryRefusal, match="quarantined"):
            async with application.router.lifespan_context(application):
                pytest.fail("a quarantined application became available")
        subprocess.run(
            [
                restore,
                "-d",
                psql_url,
                "--no-owner",
                "--no-privileges",
                "--single-transaction",
                "--exit-on-error",
                str(snapshot),
            ],
            check=True,
            capture_output=True,
            timeout=10,
        )
        async with engine.begin() as connection:
            await connection.execute(
                text("UPDATE mindpattern_recovery.quarantine SET restored_at = clock_timestamp()")
            )
        _evidence(tmp_path, archive_hash, owner, journal, retained, covered_from=datetime.now(UTC))
        with pytest.raises(recovery.RecoveryRefusal, match="does not cover"):
            await recovery._offline_recovery("approve", tmp_path)
        original_receipt = new_deletion_tombstone(
            User(id=owner, role="user", token_epoch=9),
            secret=settings.auth_token_secret,
            auth_secret_version=settings.auth_secret_version,
            now=datetime.now(UTC),
        )
        receipt = recovery.DeletionReceipt.model_validate(
            {
                name: getattr(original_receipt, name)
                for name in recovery.DeletionReceipt.model_fields
            }
        ).model_dump(mode="json")
        _evidence(
            tmp_path,
            archive_hash,
            owner,
            journal,
            retained,
            receipt={**receipt, "record_mac": "0" * 64},
        )
        with pytest.raises(recovery.RecoveryRefusal, match="deletion receipt is invalid"):
            await recovery._offline_recovery("reconcile", tmp_path)
        _evidence(tmp_path, archive_hash, owner, journal, retained, receipt=receipt)
        with pytest.raises(recovery.RecoveryRefusal, match="still present"):
            await recovery._offline_recovery("approve", tmp_path)
        await recovery._offline_recovery("reconcile", tmp_path)
        journal.write_bytes(b"changed checkpoint")
        with pytest.raises(recovery.RecoveryRefusal, match="differs from the reviewed checkpoint"):
            await recovery._offline_recovery("approve", tmp_path)
        journal.write_bytes(journal_bytes)
        await store.put(storage_key, b"X" * len(recording))
        with pytest.raises(recovery.RecoveryRefusal, match="recording differs"):
            await recovery._offline_recovery("approve", tmp_path)
        await store.put(storage_key, recording)
        await recovery._offline_recovery("approve", tmp_path)
        await recovery._offline_recovery("check", None)
        async with build_sessionmaker(engine)() as session:
            assert await session.scalar(select(User.id).where(User.id == owner)) is None
            restored_receipt = await session.get(AccountDeletionTombstone, owner)
            assert restored_receipt.token_epoch == 9
            assert restored_receipt.record_mac == original_receipt.record_mac
            assert (
                await session.scalar(select(User.id).where(User.id == retained_owner))
                == retained_owner
            )
            assert (
                await session.scalar(
                    text("SELECT evidence_sha256 FROM mindpattern_recovery.quarantine")
                )
                == hashlib.sha256((tmp_path / "review.json").read_bytes()).hexdigest()
            )
    finally:
        async with engine.begin() as connection:
            await connection.execute(text("DROP SCHEMA IF EXISTS mindpattern_recovery CASCADE"))
        await clear_public()
        await engine.dispose()
