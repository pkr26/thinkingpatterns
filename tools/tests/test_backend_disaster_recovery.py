"""Synthetic remote backup and quarantined recovery contracts."""

import asyncio
import base64
import hashlib
import hmac
import json
import os
import shutil
import subprocess
import sys
from contextlib import nullcontext
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, Mock

import pytest
from pydantic import TypeAdapter, ValidationError

ROOT = Path(__file__).resolve().parents[2]
BACKEND = ROOT / "backend"
FRESHNESS = ROOT / "deploy/backup-offsite/check-freshness.sh"
RECOVERY_TIME = datetime(2026, 10, 5, 12, 0, tzinfo=UTC)
RECOVERY_HASH = "a" * 64
RECOVERY_OWNER = "b" * 32
BARE_TAG = base64.b64encode(hashlib.sha256(b"synthetic data").digest())
TAG_SALT = b"12ab" * 8


def _epoch_name(age):
    stamp = (datetime.now(UTC) - timedelta(seconds=age)).strftime("%Y%m%dT%H%M%SZ")
    return f"mindpattern-{stamp}.dump.enc"


def test_local_backup_heartbeat_requires_the_newest_dump_sidecar(tmp_path, monkeypatch):
    monitoring = ROOT / "deploy/monitoring"
    dumps = tmp_path / "backup directory"
    dumps.mkdir()
    older = dumps / _epoch_name(120)
    newest = dumps / _epoch_name(60)
    for dump, age in [(older, 120), (newest, 60)]:
        dump.write_bytes(b"synthetic ciphertext")
        timestamp = int(datetime.now(UTC).timestamp()) - age
        os.utime(dump, (timestamp, timestamp))
    older.with_suffix(".enc.hmac").write_bytes(BARE_TAG)
    (dumps / _epoch_name(0)).mkdir()
    monkeypatch.setenv("BACKUP_TEXTFILE_DIR", str(tmp_path))
    monkeypatch.setenv("BACKUP_MAX_AGE_HOURS", "1")
    heartbeat = tmp_path / "mindpattern_backup.prom"
    for script, target in [
        ("backup-heartbeat.sh", newest),
        ("backup-heartbeat.sh", dumps),
        ("check-backup-freshness.sh", dumps),
    ]:
        result = subprocess.run(
            ["sh", str(monitoring / script), str(target)],
            capture_output=True,
            timeout=10,
        )
        assert result.returncode == 1
        assert not heartbeat.exists()

    newest.with_suffix(".enc.hmac").write_bytes(BARE_TAG)
    subprocess.run(
        ["sh", str(monitoring / "check-backup-freshness.sh"), str(dumps)],
        check=True,
        capture_output=True,
        timeout=10,
    )
    assert heartbeat.read_text().splitlines()[-1] == (
        f"mindpattern_backup_last_success_timestamp_seconds {int(newest.stat().st_mtime)}"
    )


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


def _check_local_and_listed_remote(tmp_path, monkeypatch, dump, *, local_ok, remote_ok):
    monitoring = ROOT / "deploy/monitoring"
    monkeypatch.setenv("BACKUP_TEXTFILE_DIR", str(tmp_path))
    for script in ["backup-heartbeat.sh", "check-backup-freshness.sh"]:
        result = subprocess.run(
            ["sh", str(monitoring / script), str(dump.parent)],
            capture_output=True,
            check=False,
            timeout=10,
        )
        assert result.returncode == (0 if local_ok else 1), result.stderr
    assert (tmp_path / "mindpattern_backup.prom").exists() == local_ok

    listing = "\n".join(f"{p.stat().st_size}|{p.name}" for p in dump.parent.iterdir())
    status, health, metrics = _freshness(tmp_path, monkeypatch, listing=listing)
    assert status == health == (0 if remote_ok else 1)
    assert metrics["mindpattern_offsite_backup_probe_ok"] == remote_ok


@pytest.mark.parametrize("version", ["v1", "v2"])
def test_backup_probes_accept_authenticated_pairs(tmp_path, monkeypatch, version):
    backups = tmp_path / "archives"
    backups.mkdir()
    dump = backups / _epoch_name(5)
    tag = dump.with_suffix(".enc.hmac")
    secret = "synthetic-recovery-test-key"
    signer = [sys.executable, str(ROOT / "backup/backup_mac.py")]
    env = {**os.environ, "BACKUP_KEY": secret}
    if version == "v2":
        env["BACKUP_SNAPSHOT_STARTED"] = str(int(datetime.now(UTC).timestamp()) - 5)
        subprocess.run(
            [*signer, "encrypt", str(dump), str(tag)],
            env=env,
            input=b"synthetic backup",
            capture_output=True,
            check=True,
            timeout=15,
        )
    else:
        dump.write_bytes(b"historical synthetic ciphertext")
        key = hmac.digest(secret.encode(), b"mindpattern-backup-hmac-v1", "sha256")
        tag.write_bytes(
            base64.b64encode(hmac.digest(key, dump.read_bytes(), "sha256")) + b"\n"
        )
    subprocess.run(
        [*signer, "verify", str(dump)],
        env=env,
        check=True,
        capture_output=True,
        timeout=15,
    )
    _check_local_and_listed_remote(
        tmp_path, monkeypatch, dump, local_ok=True, remote_ok=True
    )


@pytest.mark.parametrize(
    ("ciphertext", "sidecar", "local_ok", "remote_ok"),
    [
        pytest.param(b"data", BARE_TAG, True, True, id="legacy-no-lf"),
        pytest.param(
            b"data", b"v2 0 " + TAG_SALT + b" " + BARE_TAG, True, True, id="v2-min-size"
        ),
        pytest.param(
            b"data",
            b"v2 10000000000 " + TAG_SALT + b" " + BARE_TAG + b"\n",
            True,
            True,
            id="v2-max-size",
        ),
        pytest.param(b"data", None, False, False, id="missing-sidecar"),
        pytest.param(None, BARE_TAG, False, False, id="missing-ciphertext"),
        pytest.param(b"", BARE_TAG, False, False, id="empty-ciphertext"),
        pytest.param(b"data", b"", False, False, id="empty-sidecar"),
        pytest.param(b"data", BARE_TAG[:-1], False, False, id="legacy-too-short"),
        pytest.param(b"data", BARE_TAG + b"\n\n", False, False, id="legacy-too-long"),
        pytest.param(b"data", b"x" * 81, False, False, id="v2-too-short"),
        pytest.param(b"data", b"x" * 94, False, False, id="v2-too-long"),
        pytest.param(b"data", b"!" * 44, False, True, id="invalid-tag-plausible-size"),
        pytest.param(b"data", BARE_TAG + b"\0", False, True, id="nul-in-place-of-newline"),
        pytest.param(
            b"data",
            b"v2 x " + TAG_SALT + b" " + BARE_TAG,
            False,
            True,
            id="invalid-epoch-plausible-size",
        ),
        pytest.param(
            b"data",
            b"v2 0 " + b"X" * 32 + b" " + BARE_TAG,
            False,
            True,
            id="invalid-salt-plausible-size",
        ),
    ],
)
def test_backup_probes_check_pairs_and_sizes(
    tmp_path, monkeypatch, ciphertext, sidecar, local_ok, remote_ok
):
    backups = tmp_path / "archives"
    backups.mkdir()
    dump = backups / _epoch_name(5)
    if ciphertext is not None:
        dump.write_bytes(ciphertext)
    if sidecar is not None:
        dump.with_suffix(".enc.hmac").write_bytes(sidecar)
    _check_local_and_listed_remote(
        tmp_path, monkeypatch, dump, local_ok=local_ok, remote_ok=remote_ok
    )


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
45|{orphan}.hmac|unrelated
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


@pytest.mark.parametrize("fetch_fails", [False, True])
def test_remote_restore_uses_a_private_volume_without_source_database(
    tmp_path, monkeypatch, fetch_fails
):
    docker = tmp_path / "docker"
    volume = tmp_path / "owned-remote-volume"
    archive = "mindpattern-20200101T000000Z.dump.enc"
    database_image = f"ghcr.io/fixture/fathom-db@sha256:{'a' * 64}"
    docker.write_text(
        f"#!{sys.executable}\n"
        r"""import os, pathlib, re, shutil, subprocess, sys
args = sys.argv[1:]
volume = pathlib.Path(__file__).with_name('owned-remote-volume')
database_image = os.environ['FAKE_RESTORE_DATABASE_IMAGE']
container_id = 'd' * 64
if args[0] == 'volume':
    if args == ['volume', 'create']:
        volume.mkdir()
        print(volume.name)
    else:
        assert args == ['volume', 'rm', volume.name]
        shutil.rmtree(volume)
elif args[0] == 'compose':
    if args[-3:] == ['config', '--images', 'db']:
        print(database_image)
        raise SystemExit(0)
    if 'exec' in args or 'up' in args or '--no-deps' not in args and 'backup-offsite' not in args:
        raise SystemExit('a source service was contacted')
    mount = args[args.index('-v') + 1]
    if args[-1] == 'test -w /backups':
        assert mount == f'{volume.name}:/backups'
        (volume / 'initialized').touch()
    else:
        assert mount == f'{volume.name}:/restore' and (volume / 'initialized').is_file()
        if 'backup-offsite' in args:
            assert 'BACKUP_OFFSITE_MODE=fetch' in args
            if os.environ['FAKE_REMOTE_FETCH_FAILS'] == '1':
                raise SystemExit('synthetic offsite unavailable')
            archive = volume / 'mindpattern-20200101T000000Z.dump.enc'
            archive.write_bytes(b'ciphertext')
            archive.with_suffix('.enc.hmac').write_bytes(b'tag')
            (volume / 'mindpattern-20200102T000000Z.dump.enc').write_bytes(b'incomplete')
        elif args[-2:] == ['sh', '/restore']:
            selected = subprocess.check_output(['sh', '-c', args[-3], 'sh', str(volume)], text=True)
            print('/restore/' + pathlib.Path(selected).name if selected else '')
        else:
            assert 'FILE=mindpattern-20200101T000000Z.dump.enc' in args
            sys.stdout.write('fake archive stream')
elif args[0] == 'run':
    assert os.environ['FAKE_REMOTE_FETCH_FAILS'] == '0'
    assert args == ['run', '--rm', '-d', '--network', 'none', '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', database_image, '-c', 'listen_addresses=']
    print(container_id)
elif args[0] == 'rm':
    assert args == ['rm', '--force', '--volumes', container_id]
elif args[0] == 'exec':
    assert args[1 if args[1] != '-i' else 2] == container_id
    if 'pg_restore' in args:
        assert '--no-owner' in args and '--no-privileges' in args and '--exit-on-error' in args
        sys.stdin.read()
    if 'psql' in args:
        query = args[-1]
        if match := re.search(r'public\.(\w+)', query):
            print(match.group(1))
        elif 'version_num' in query:
            print('revision')
        else:
            print('1')
else:
    raise SystemExit(f'unexpected Docker action: {args}')
"""
    )
    docker.chmod(0o700)
    monkeypatch.setenv("PATH", f"{tmp_path}{os.pathsep}{os.environ['PATH']}")
    monkeypatch.setenv("FAKE_REMOTE_FETCH_FAILS", "1" if fetch_fails else "0")
    monkeypatch.setenv("FAKE_RESTORE_DATABASE_IMAGE", database_image)
    result = subprocess.run(
        ["bash", str(BACKEND / "scripts/rehearse_restore.sh"), "--dev", "--remote"],
        check=False,
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert not volume.exists()
    if fetch_fails:
        assert result.returncode == 1
        assert "off-site fetch failed" in result.stderr
        assert "RESTORE REHEARSAL PASSED" not in result.stdout
        return
    assert result.returncode == 0, result.stderr
    assert f"newest backup: {archive}" in result.stdout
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


@pytest.fixture
def recovery_module(monkeypatch):
    monkeypatch.setenv("MINDPATTERN_ENV", "development")
    monkeypatch.syspath_prepend(str(BACKEND))
    from app import recovery

    return recovery


def test_recovery_evidence_types_preserve_exact_bounds(recovery_module):
    recovery = recovery_module
    for annotation, sample in (
        (recovery.SHA256, RECOVERY_HASH),
        (recovery.ObjectID, RECOVERY_OWNER),
    ):
        adapter = TypeAdapter(annotation)
        assert adapter.validate_python(sample) == sample
        with pytest.raises(ValidationError):
            adapter.validate_python(sample[:-1])

    reference = TypeAdapter(recovery.EvidenceReference)
    assert reference.validate_python(" x ") == "x"
    assert reference.validate_python("x" * 4096) == "x" * 4096
    for invalid in (" ", "x" * 4097):
        with pytest.raises(ValidationError):
            reference.validate_python(invalid)

    receipt = {
        "user_id": RECOVERY_OWNER,
        "role": "user",
        "token_epoch": 2**63 - 1,
        "auth_secret_version": 2**31 - 1,
        "deleted_at": RECOVERY_TIME,
        "expires_at": RECOVERY_TIME + timedelta(days=30),
        "record_version": 1,
        "record_mac": RECOVERY_HASH,
    }
    for name in ("token_epoch", "auth_secret_version"):
        assert getattr(recovery.DeletionReceipt.model_validate(receipt), name) == receipt[name]
        assert getattr(recovery.DeletionReceipt.model_validate({**receipt, name: 1}), name) == 1
        for invalid in (0, receipt[name] + 1, "1"):
            with pytest.raises(ValidationError):
                recovery.DeletionReceipt.model_validate({**receipt, name: invalid})
    with pytest.raises(ValidationError):
        recovery.DeletionReceipt.model_validate({**receipt, "unexpected": True})

    properties = recovery.Erasures.model_json_schema()["properties"]
    assert properties["erased_owner_ids"]["maxItems"] == 250_000
    assert properties["deletion_receipts"]["maxItems"] == 250_000
    assert (
        recovery.AudioInventory.model_json_schema()["properties"]["attachments"]["maxProperties"]
        == 250_000
    )


def test_recovery_evidence_reader_uses_bounded_binary_reads(recovery_module, monkeypatch):
    recovery = recovery_module
    assert recovery.MAX_EVIDENCE_BYTES == 32 * 1024 * 1024
    monkeypatch.setattr(recovery, "MAX_EVIDENCE_BYTES", 4)

    class RecordingBytes(BytesIO):
        def read(self, size=-1):
            assert size == 5
            return super().read(size)

    for data in (b"test", b"", b"extra"):
        opener = Mock(return_value=RecordingBytes(data))
        path = SimpleNamespace(open=opener)
        if data == b"test":
            assert recovery._read_evidence(path) == data
        else:
            with pytest.raises(recovery.RecoveryRefusal) as refusal:
                recovery._read_evidence(path)
            assert str(refusal.value) == "a required recovery evidence file is empty or too large"
        opener.assert_called_once_with("rb")

    path = SimpleNamespace(open=Mock(side_effect=OSError))
    with pytest.raises(recovery.RecoveryRefusal) as refusal:
        recovery._read_evidence(path)
    assert str(refusal.value) == "a required recovery evidence file is unavailable"


def _recovery_evidence_bytes(case):
    erased_owner_ids = [RECOVERY_OWNER]
    if case == "duplicate-owners":
        erased_owner_ids.append(RECOVERY_OWNER)
    erasures = json.dumps(
        {
            "source": "synthetic erasure evidence",
            "covered_from": (RECOVERY_TIME - timedelta(hours=1)).isoformat(),
            "covered_through": RECOVERY_TIME.isoformat(),
            "erased_owner_ids": erased_owner_ids,
        }
    ).encode()
    audio = json.dumps(
        {"source": "synthetic audio inventory", "scope": "disabled", "attachments": {}}
    ).encode()
    review = json.dumps(
        {
            "archive_sha256": RECOVERY_HASH,
            "erasures_sha256": hashlib.sha256(erasures).hexdigest(),
            "audio_sha256": hashlib.sha256(audio).hexdigest(),
            "audit_journal_sha256": RECOVERY_HASH,
            "audit_checkpoint_reference": "synthetic checkpoint",
            "credentials_and_sharing_reference": "synthetic review",
            "operator": "synthetic operator",
        }
    ).encode()
    return {
        "review.json": b"not-json" if case == "malformed-review" else review,
        "erasures.json": erasures + b"\n" if case == "changed-erasures" else erasures,
        "audio.json": audio + b"\n" if case == "changed-audio" else audio,
    }


@pytest.mark.parametrize(
    ("case", "error"),
    [
        ("matching", None),
        ("malformed-review", "a recovery evidence file is malformed"),
        ("changed-erasures", "the review does not bind these evidence files"),
        ("changed-audio", "the review does not bind these evidence files"),
        ("duplicate-owners", "erasure evidence contains duplicate owner IDs"),
    ],
)
def test_recovery_manifest_binds_the_exact_evidence_bytes(
    monkeypatch, tmp_path, case, error
):
    monkeypatch.setenv("MINDPATTERN_ENV", "development")
    monkeypatch.syspath_prepend(str(BACKEND))
    from app import recovery

    files = _recovery_evidence_bytes(case)
    for name, content in files.items():
        (tmp_path / name).write_bytes(content)
    if error:
        with pytest.raises(recovery.RecoveryRefusal) as refusal:
            recovery._load_evidence(tmp_path)
        assert str(refusal.value) == error
    else:
        review, erasures, audio, digest = recovery._load_evidence(tmp_path)
        assert review.operator == "synthetic operator"
        assert erasures.erased_owner_ids == [RECOVERY_OWNER]
        assert erasures.deletion_receipts == []
        assert audio.scope == "disabled" and audio.attachments == {}
        assert digest == hashlib.sha256(files["review.json"]).hexdigest()


def test_recovery_coverage_has_inclusive_snapshot_boundaries(recovery_module, monkeypatch):
    recovery = recovery_module
    monkeypatch.setattr(
        recovery,
        "datetime",
        SimpleNamespace(strptime=datetime.strptime, fromtimestamp=datetime.fromtimestamp, now=lambda _tz: RECOVERY_TIME),
    )
    snapshot = RECOVERY_TIME - timedelta(hours=2)
    quarantined = RECOVERY_TIME - timedelta(hours=1)
    state = {
        "archive_name": f"mindpattern-{snapshot:%Y%m%dT%H%M%SZ}.dump.enc",
        "archive_sha256": RECOVERY_HASH,
        "snapshot_started_at": snapshot,
        "quarantined_at": quarantined,
    }
    review = SimpleNamespace(archive_sha256=RECOVERY_HASH)
    erasures = SimpleNamespace(covered_from=snapshot, covered_through=quarantined)
    assert recovery._validate_coverage(state, review, erasures) is None
    assert recovery._validate_coverage({**state, "quarantined_at": snapshot}, review, erasures) is None
    assert (
        recovery._validate_coverage(
            state, review, SimpleNamespace(covered_from=snapshot, covered_through=RECOVERY_TIME)
        )
        is None
    )
    later_label = f"mindpattern-{quarantined:%Y%m%dT%H%M%SZ}.dump.enc"
    with pytest.raises(recovery.RecoveryRefusal, match="does not cover"):
        recovery._validate_coverage(
            {**state, "archive_name": later_label}, review,
            SimpleNamespace(covered_from=quarantined, covered_through=quarantined),
        )
    legacy = {k: v for k, v in state.items() if k != "snapshot_started_at"}
    with pytest.raises(recovery.RecoveryRefusal, match="does not cover"):
        recovery._validate_coverage(legacy, review, erasures)
    recovery._validate_coverage(legacy, review, SimpleNamespace(
        covered_from=datetime.fromtimestamp(0, UTC), covered_through=quarantined
    ))
    with pytest.raises(recovery.RecoveryRefusal, match="does not cover"):
        recovery._validate_coverage(
            legacy,
            review,
            SimpleNamespace(covered_from=datetime.fromtimestamp(1, UTC), covered_through=quarantined),
        )
    for changes in ({"archive_name": "unrecognized"}, {"archive_sha256": "c" * 64}):
        with pytest.raises(recovery.RecoveryRefusal) as refusal:
            recovery._validate_coverage({**state, **changes}, review, erasures)
        assert str(refusal.value) == "the review is for a different database snapshot"
    for changes in (
        {"covered_from": snapshot + timedelta(microseconds=1)},
        {"covered_through": quarantined - timedelta(microseconds=1)},
        {"covered_through": RECOVERY_TIME + timedelta(microseconds=1)},
    ):
        with pytest.raises(recovery.RecoveryRefusal) as refusal:
            recovery._validate_coverage(
                state, review, SimpleNamespace(**(vars(erasures) | changes))
            )
        assert (
            str(refusal.value) == "independent erasure evidence does not cover the recovery window"
        )


@pytest.mark.parametrize(
    ("command", "failure", "status", "message"),
    [
        ("check", None, 0, None),
        ("migrate", None, 0, None),
        ("reconcile", None, 0, None),
        (
            "approve",
            None,
            0,
            "recovery: approved; retain the reviewed evidence and verify readiness before reopening",
        ),
        ("check", "refusal", 1, "recovery: synthetic refusal"),
        (
            "check",
            "error",
            1,
            "recovery: required database, evidence, or storage verification failed",
        ),
    ],
)
def test_recovery_cli_dispatch_and_output(
    recovery_module, monkeypatch, capsys, command, failure, status, message
):
    recovery = recovery_module
    calls = []

    async def dispatch(choice, evidence):
        calls.append((choice, evidence))
        if failure == "refusal":
            raise recovery.RecoveryRefusal("synthetic refusal")
        if failure == "error":
            raise RuntimeError("synthetic internal diagnostic")

    evidence = Path("virtual-recovery-evidence")
    monkeypatch.setattr(recovery, "_offline_recovery", dispatch)
    monkeypatch.setattr(sys, "argv", ["recovery", command, "--evidence", str(evidence)])
    assert recovery.main() == status
    assert calls == [(command, evidence)]
    output = capsys.readouterr()
    assert output.out == (f"{message}\n" if message and not failure else "")
    assert output.err == (f"{message}\n" if failure else "")


def test_recovery_python_module_dispatches_to_cli(recovery_module, monkeypatch):
    import runpy

    # Observe CLI entry without executing the offline recovery coroutine.
    dispatch = Mock(side_effect=lambda operation: operation.close())
    monkeypatch.setattr(asyncio, "run", dispatch)
    monkeypatch.setattr(sys, "argv", [recovery_module.__name__, "check"])
    monkeypatch.delitem(sys.modules, "app.recovery", raising=False)
    with pytest.raises(SystemExit) as exiting:
        runpy.run_module("app.recovery", run_name="__main__")
    assert exiting.value.code == 0
    assert dispatch.call_count == 1


def test_recovery_operator_help_is_available():
    result = subprocess.run(
        [sys.executable, "-m", "app.recovery", "--help"],
        cwd=BACKEND,
        env={**os.environ, "MINDPATTERN_ENV": "development"},
        capture_output=True,
        text=True,
        check=True,
        timeout=10,
    )
    assert "{check,migrate,reconcile,approve}" in result.stdout
    assert "--evidence" in result.stdout


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("case", "message"),
    [
        ("verified", None),
        ("verified-two", None),
        ("disabled", None),
        ("deletion-work", "audio deletion work is outstanding"),
        ("disabled-config", "disabled audio evidence does not match the recovery configuration"),
        ("disabled-inventory", "disabled audio evidence does not match the recovery configuration"),
        ("missing", "a restored recording is absent from the reviewed audio inventory"),
        ("empty", "a restored recording exceeds the configured size limit"),
        ("oversized", "a restored recording exceeds the configured size limit"),
        ("wrong-bytes", "a restored recording differs from the reviewed audio inventory"),
        ("wrong-length", "a restored recording differs from the reviewed audio inventory"),
        ("unmatched", "the reviewed audio inventory contains an unmatched recording"),
    ],
)
async def test_recovery_audio_reader_verifies_mocked_inventory(
    recovery_module, monkeypatch, case, message
):
    from app.services import audio_store

    recovery = recovery_module
    attachment = SimpleNamespace(
        id=RECOVERY_OWNER,
        storage_key="fixture-object",
        size_bytes={"empty": 0, "oversized": 2}.get(case, 1),
    )
    objects = [attachment]
    if case == "verified-two":
        objects.append(SimpleNamespace(id="c" * 32, storage_key="second-object", size_bytes=1))
    settings = SimpleNamespace(
        audio_enabled=case not in {"disabled", "disabled-inventory"}, audio_max_body_bytes=1
    )
    attachments = (
        {}
        if case in {"disabled", "disabled-config", "missing"}
        else {
            item.id: hashlib.sha256(b"" if case == "wrong-length" else b"x").hexdigest()
            for item in objects
        }
    )
    evidence = recovery.AudioInventory(
        source="synthetic inventory",
        scope="disabled" if case.startswith("disabled") else "verified",
        attachments=attachments,
    )
    rows = MagicMock()
    rows.__aiter__.return_value = [] if case in {"disabled", "unmatched"} else objects
    rows.close = AsyncMock()
    session = SimpleNamespace(
        scalar=AsyncMock(return_value="synthetic-job" if case == "deletion-work" else None),
        stream_scalars=AsyncMock(return_value=rows),
    )
    get = AsyncMock(return_value={"wrong-bytes": b"y", "wrong-length": b""}.get(case, b"x"))
    locate = Mock(return_value=SimpleNamespace(get=get))
    monkeypatch.setattr(audio_store, "store_for_object", locate)
    if message is None:
        await recovery._check_audio(session, settings, evidence)
    else:
        with pytest.raises(recovery.RecoveryRefusal) as refusal:
            await recovery._check_audio(session, settings, evidence)
        assert str(refusal.value) == message

    assert session.scalar.await_count == 1
    assert tuple(session.scalar.await_args.args[0].compile().params.values()) == (1,)
    if case in {"deletion-work", "disabled-config", "disabled-inventory"}:
        session.stream_scalars.assert_not_awaited()
    else:
        assert session.stream_scalars.await_count == 1
        assert session.stream_scalars.await_args.args[0].get_execution_options()["yield_per"] == 100
        rows.close.assert_awaited_once_with()
    if case in {"verified", "verified-two", "wrong-bytes", "wrong-length"}:
        assert [call.args for call in locate.call_args_list] == [
            (settings, item) for item in objects
        ]
        assert [call.args for call in get.await_args_list] == [
            (item.storage_key,) for item in objects
        ]
        assert all(call.kwargs == {"max_bytes": 1} for call in get.await_args_list)
    else:
        locate.assert_not_called()
        get.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["clear", "pending-job", "present-owner"])
async def test_recovery_erasure_reads_follow_complete_bounded_pages(recovery_module, case):
    recovery = recovery_module
    owners = [f"{index:032x}" for index in range(501)]
    if case == "pending-job":
        results = ["synthetic-job"]
    else:
        results = [None, None, owners[-1] if case == "present-owner" else None]
    session = SimpleNamespace(scalar=AsyncMock(side_effect=results))
    erasures = SimpleNamespace(erased_owner_ids=owners)
    if case == "clear":
        await recovery._check_erasures(session, erasures)
    else:
        with pytest.raises(recovery.RecoveryRefusal) as refusal:
            await recovery._check_erasures(session, erasures)
        assert str(refusal.value) == (
            "account deletion work is outstanding"
            if case == "pending-job"
            else "a post-snapshot erased account is still present"
        )
    values = [
        list(call.args[0].compile().params.values()) for call in session.scalar.await_args_list
    ]
    assert values == (
        [[1]] if case == "pending-job" else [[1], [owners[:500], 1], [owners[500:], 1]]
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["verify", "reconcile", "changed", "missing"])
async def test_recovery_receipt_persistence_uses_supplied_rows(recovery_module, case):
    recovery = recovery_module
    receipt_fields = dict.fromkeys(recovery.DeletionReceipt.model_fields, "synthetic")
    first = SimpleNamespace(**(receipt_fields | {"user_id": RECOVERY_OWNER}))
    next_owner = "c" * 32
    second = SimpleNamespace(**(receipt_fields | {"user_id": next_owner}))
    changed = SimpleNamespace(**(vars(second) | {"token_epoch": 2}))
    expected = {
        "verify": second,
        "reconcile": None,
        "changed": changed,
        "missing": None,
    }[case]
    session = SimpleNamespace(
        get=AsyncMock(side_effect=[first, expected]),
        merge=AsyncMock(),
        commit=AsyncMock(),
    )
    receipts = {RECOVERY_OWNER: first, next_owner: second}
    if case in {"changed", "missing"}:
        with pytest.raises(recovery.RecoveryRefusal) as refusal:
            await recovery._restore_receipts(session, receipts, verify_only=True)
        assert str(refusal.value) == "an authenticated deletion receipt was not preserved"
    else:
        await recovery._restore_receipts(session, receipts, verify_only=case == "verify")
    assert [call.args[1] for call in session.get.await_args_list] == list(receipts)
    if case == "reconcile":
        session.merge.assert_awaited_once_with(second)
        session.commit.assert_awaited_once_with()
    else:
        session.merge.assert_not_awaited()
        session.commit.assert_not_awaited()


@pytest.mark.parametrize(
    "case",
    [
        "first-instant",
        "last-instant",
        "duplicate",
        "foreign",
        "fractional",
        "early",
        "late",
        "expiry",
        "unverified",
    ],
)
def test_recovery_receipt_metadata_is_checked_before_persistence(
    recovery_module, monkeypatch, case
):
    from app.config import MAX_TOKEN_TTL_SECONDS
    from app.security import deletion_tombstone

    recovery = recovery_module
    first, last = RECOVERY_TIME - timedelta(hours=2), RECOVERY_TIME - timedelta(hours=1)
    deleted_at = {
        "last-instant": last,
        "fractional": first + timedelta(microseconds=1),
        "early": first - timedelta(seconds=1),
        "late": last + timedelta(seconds=1),
    }.get(case, first)
    fields = {
        "user_id": "c" * 32 if case == "foreign" else RECOVERY_OWNER,
        "role": "user",
        "token_epoch": 2,
        "auth_secret_version": 1,
        "deleted_at": deleted_at,
        "expires_at": deleted_at + timedelta(seconds=MAX_TOKEN_TTL_SECONDS + (case == "expiry")),
        "record_version": 1,
        "record_mac": RECOVERY_HASH,
    }
    receipt = recovery.DeletionReceipt.model_validate(fields)
    erasures = SimpleNamespace(
        erased_owner_ids=[RECOVERY_OWNER],
        covered_from=first,
        covered_through=last,
        deletion_receipts=[receipt, receipt] if case == "duplicate" else [receipt],
    )
    settings = SimpleNamespace(auth_token_secret=object(), auth_secret_version=1)
    validate = Mock(return_value=case != "unverified")
    monkeypatch.setattr(deletion_tombstone, "verifies_deletion_tombstone", validate)
    monkeypatch.setattr(recovery, "datetime", SimpleNamespace(now=lambda _tz: RECOVERY_TIME))

    if case in {"first-instant", "last-instant"}:
        rows = recovery._validated_receipts(settings, erasures)
        assert list(rows) == [RECOVERY_OWNER]
        assert {name: getattr(rows[RECOVERY_OWNER], name) for name in fields} == fields
        validate.assert_called_once_with(
            rows[RECOVERY_OWNER],
            secret=settings.auth_token_secret,
            auth_secret_version=1,
            now=RECOVERY_TIME,
        )
    else:
        with pytest.raises(recovery.RecoveryRefusal) as refusal:
            recovery._validated_receipts(settings, erasures)
        assert str(refusal.value) == "a deletion receipt is invalid for this recovery"


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["idle", "blocked", "deletions-then-idle", "full-budget"])
async def test_recovery_maintenance_respects_the_local_work_budget(
    recovery_module, monkeypatch, case
):
    from app.services import account_deletion, audio_store

    recovery = recovery_module
    owners = [f"{index:032x}" for index in range(501)]
    erasures, settings = SimpleNamespace(erased_owner_ids=owners), object()
    first, second = SimpleNamespace(id=owners[0]), SimpleNamespace(id=owners[-1])
    session = SimpleNamespace(
        scalars=AsyncMock(side_effect=[[first], [second]]), commit=AsyncMock()
    )
    idle = SimpleNamespace(backlog=False, rows_deleted=0)
    blocked = SimpleNamespace(backlog=True, rows_deleted=0, user_id=owners[0])
    pending = SimpleNamespace(backlog=True, rows_deleted=1)
    progress, removed, steps = {
        "idle": ([idle], [0], 1),
        "blocked": ([blocked, blocked], [0, 0], 2),
        "deletions-then-idle": ([idle, pending, idle], [1, 0, 0], 3),
        "full-budget": ([pending] * 1001, [0] * 1001, 1000),
    }[case]
    stage = Mock()
    purge = AsyncMock(side_effect=progress)
    drain = AsyncMock(side_effect=removed)
    check = AsyncMock()
    monkeypatch.setattr(account_deletion, "stage_account_deletion", stage)
    monkeypatch.setattr(account_deletion, "purge_one_account_page", purge)
    monkeypatch.setattr(audio_store, "drain_audio_deletions", drain)
    monkeypatch.setattr(recovery, "_check_erasures", check)

    await recovery._reconcile_erasures(session, settings, erasures)

    queries = [call.args[0] for call in session.scalars.await_args_list]
    assert [list(query.compile().params.values()) for query in queries] == [
        [owners[:500]],
        [owners[500:]],
    ]
    assert [call.args for call in stage.call_args_list] == [(session, first), (session, second)]
    assert session.commit.await_count == 2 + steps
    assert purge.await_count == drain.await_count == steps
    check.assert_awaited_once_with(session, erasures)


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["waiting-provider", "inactive-without-job", "already-staged"])
async def test_recovery_reconciles_all_runnable_erased_accounts(
    recovery_module, tmp_path, case
):
    from app.config import Settings
    from app.db import build_engine, build_sessionmaker, init_models
    from app.models import AccountDeletionJob, AudioDeletion, User

    settings = Settings(
        environment="development", database_url=f"sqlite+aiosqlite:///{tmp_path / 'recovery.db'}"
    )
    owner = "a" * 32
    waiting_owner = "b" * 32
    now = datetime.now(UTC)
    erasures = SimpleNamespace(erased_owner_ids=[owner])
    engine = build_engine(settings.database_url)
    try:
        await init_models(engine)
        async with build_sessionmaker(engine)() as session:
            session.add(
                User(
                    id=owner,
                    username="synthetic-erasure",
                    salt="synthetic-salt",
                    verifier=b"v" * 32,
                    scrypt_salt=b"s" * 16,
                    is_active=case == "waiting-provider",
                )
            )
            if case == "waiting-provider":
                session.add_all(
                    [
                        AccountDeletionJob(
                            user_id=waiting_owner,
                            role="user",
                            phase="audio_wait",
                            updated_at=now - timedelta(minutes=5),
                        ),
                        AudioDeletion(
                            owner_id=waiting_owner,
                            backend="local",
                            storage_key="synthetic-object",
                            not_before=now + timedelta(hours=1),
                        ),
                    ]
                )
            if case == "already-staged":
                session.add(AccountDeletionJob(user_id=owner, role="user"))
            await session.commit()

            if case == "waiting-provider":
                with pytest.raises(
                    recovery_module.RecoveryRefusal, match="account deletion work is outstanding"
                ):
                    await recovery_module._reconcile_erasures(session, settings, erasures)
                assert await session.get(AccountDeletionJob, waiting_owner) is not None
            else:
                await recovery_module._reconcile_erasures(session, settings, erasures)

            assert await session.get(User, owner) is None
            assert await session.get(AccountDeletionJob, owner) is None
    finally:
        await engine.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("case", "message"),
    [
        ("verified", None),
        ("historic", None),
        ("not-mounted", "the independent audit checkpoint is not mounted"),
        ("initial-digest", "the mounted audit journal differs from the reviewed checkpoint"),
        ("missing-verifier", "audit verification keys are unavailable"),
        ("unreadable-index", "the mounted audit journal is corrupt"),
        ("missing-state", "the audit journal and database do not share a checkpoint"),
        ("sequence", "the audit journal and database do not share a checkpoint"),
        ("hash", "the audit journal and database do not share a checkpoint"),
        ("verification", "a restored audit chain could not be authenticated"),
        ("retained-age", "a retained audit chain lacks its independent checkpoint"),
        ("retained-rows", "a retained audit chain lacks its independent checkpoint"),
        ("unmatched", "the audit journal contains an unmatched checkpoint"),
        ("final-digest", "the mounted audit checkpoint changed during verification"),
    ],
)
async def test_recovery_audit_checks_use_only_mocked_checkpoint_data(
    recovery_module, monkeypatch, case, message
):
    from app.api import _audit

    recovery = recovery_module
    path = "virtual-audit-journal"
    body = b"synthetic immutable journal"
    expected_hash = hashlib.sha256(body).hexdigest()
    journal = MagicMock()
    journal.__str__.return_value = path
    journal.open.side_effect = [
        BytesIO(b"other" if case == "initial-digest" else body),
        BytesIO(b"other" if case == "final-digest" else body),
    ]
    cutoff = RECOVERY_TIME - timedelta(days=1)
    keyring = {} if case == "missing-verifier" else {1: object()}
    settings = SimpleNamespace(
        audit_journal_path="" if case == "not-mounted" else path,
        access_log_retention_days=1,
        audit_mac_keyring=keyring,
        audit_mac_key_version=1,
    )
    state = (
        None
        if case == "missing-state"
        else SimpleNamespace(
            head_seq=1,
            head_hash=RECOVERY_HASH,
            head_at=cutoff if case == "retained-age" else cutoff - timedelta(days=1),
        )
    )
    checkpoint = (
        None
        if case in {"historic", "retained-age", "retained-rows"}
        else SimpleNamespace(
            seq=2 if case == "sequence" else 1,
            entry_hash="c" * 64 if case == "hash" else RECOVERY_HASH,
        )
    )
    index = SimpleNamespace(
        corrupt=case == "unreadable-index",
        get=Mock(return_value=checkpoint),
        owner_ids_after=Mock(side_effect=[[RECOVERY_OWNER], []]),
    )
    rows = MagicMock()
    rows.__aiter__.return_value = [RECOVERY_OWNER]
    rows.close = AsyncMock()
    session = SimpleNamespace(
        stream_scalars=AsyncMock(return_value=rows),
        get=AsyncMock(return_value=state),
        scalar=AsyncMock(return_value=0 if case == "unmatched" else 1),
    )
    verify = AsyncMock(
        return_value=SimpleNamespace(
            ok=case != "verification", rows_checked=int(case == "retained-rows")
        )
    )
    build_index = Mock(return_value=nullcontext(index))
    monkeypatch.setattr(recovery, "Path", Mock(return_value=journal))
    monkeypatch.setattr(recovery, "datetime", SimpleNamespace(now=lambda _tz: RECOVERY_TIME))
    monkeypatch.setattr(_audit, "verify_access_log_chain", verify)
    monkeypatch.setattr(_audit, "build_journal_evidence_index", build_index)

    if message is None:
        await recovery._check_audit(session, settings, expected_hash)
    else:
        with pytest.raises(recovery.RecoveryRefusal) as refusal:
            await recovery._check_audit(session, settings, expected_hash)
        assert str(refusal.value) == message
    if session.stream_scalars.await_count:
        rows.close.assert_awaited_once_with()
    if case in {"verified", "historic", "final-digest"}:
        assert [call.args for call in journal.open.call_args_list] == [("rb",), ("rb",)]
        build_index.assert_called_once_with(path)
        verify.assert_awaited_once_with(
            session,
            RECOVERY_OWNER,
            mac_keys=keyring,
            current_mac_key_version=1,
            retention_cutoff=cutoff,
            journal_evidence=index,
        )
        assert [call.args for call in index.owner_ids_after.call_args_list] == [
            (None, 500),
            (RECOVERY_OWNER, 500),
        ]


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["unconfigured", "missing", "plain", "locked"])
async def test_recovery_quarantine_reads_use_only_the_supplied_connection(recovery_module, case):
    recovery = recovery_module
    state = {"restored_at": RECOVERY_TIME, "approved_at": None, "evidence_sha256": None}
    mappings = SimpleNamespace(one_or_none=lambda: None if case == "missing" else state)
    connection = SimpleNamespace(
        scalar=AsyncMock(return_value=case != "unconfigured"),
        execute=AsyncMock(return_value=SimpleNamespace(mappings=lambda: mappings)),
    )
    kwargs = {"lock": True} if case == "locked" else {}
    if case == "missing":
        with pytest.raises(recovery.RecoveryRefusal) as refusal:
            await recovery._quarantine(connection, **kwargs)
        assert str(refusal.value) == "recovery quarantine has no approval record"
    else:
        assert await recovery._quarantine(connection, **kwargs) == (
            None if case == "unconfigured" else state
        )
    assert connection.scalar.await_count == 1
    assert str(connection.scalar.await_args.args[0]) == (
        "SELECT EXISTS (SELECT FROM pg_catalog.pg_namespace WHERE nspname = 'mindpattern_recovery')"
    )
    if case == "unconfigured":
        connection.execute.assert_not_awaited()
    else:
        assert connection.execute.await_count == 1
        assert str(connection.execute.await_args.args[0]) == (
            "SELECT * FROM mindpattern_recovery.quarantine WHERE id = 1"
            + (" FOR UPDATE" if case == "locked" else "")
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("missing", [None, "restored_at", "approved_at", "evidence_sha256"])
async def test_recovery_readiness_checks_supplied_quarantine_metadata(
    recovery_module, monkeypatch, missing
):
    recovery = recovery_module
    connection = object()
    state = {
        "restored_at": RECOVERY_TIME,
        "approved_at": RECOVERY_TIME,
        "evidence_sha256": RECOVERY_HASH,
    }
    if missing:
        state[missing] = None
    inspect_metadata = AsyncMock(return_value=state)
    monkeypatch.setattr(recovery, "_quarantine", inspect_metadata)
    if missing is None:
        await recovery.require_recovery_approval(connection)
    else:
        with pytest.raises(recovery.RecoveryRefusal) as refusal:
            await recovery.require_recovery_approval(connection)
        assert str(refusal.value) == "database is quarantined pending recovery approval"
    inspect_metadata.assert_awaited_once_with(connection)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("case", "command", "message"),
    [
        ("sqlite-check", "check", None),
        ("sqlite-refusal", "migrate", "this recovery procedure requires PostgreSQL"),
        ("check", "check", None),
        ("busy", "migrate", "another recovery operation or API process owns this database"),
        ("missing-restore", "migrate", "the target is not an unapproved completed restore"),
        ("pending-restore", "migrate", "the target is not an unapproved completed restore"),
        ("completed-review", "migrate", "the target is not an unapproved completed restore"),
        ("migration", "migrate", None),
        ("migration-failure", "migrate", "offline recovery migration failed"),
        ("missing-evidence", "reconcile", "an evidence directory is required"),
        ("revision-mismatch", "reconcile", "the restored database must match this release schema"),
        ("reconcile", "reconcile", None),
        ("review-record", "approve", None),
    ],
)
async def test_recovery_dispatch_routes_only_to_mocked_adapters(
    recovery_module, monkeypatch, case, command, message
):
    from app import config

    recovery = recovery_module
    url = "sqlite+aiosqlite://" if case.startswith("sqlite") else "postgresql+asyncpg://invalid"
    settings = SimpleNamespace(database_url=url)
    directory = None if case == "missing-evidence" else Path("virtual-recovery-evidence")
    scalar_result = {"busy": False, "revision-mismatch": "other"}.get(case, recovery.SCHEMA_HEAD)
    connection = SimpleNamespace(
        scalar=AsyncMock(return_value=scalar_result),
        execute=AsyncMock(),
    )
    session = object()
    engine = SimpleNamespace(begin=Mock(return_value=nullcontext(connection)), dispose=AsyncMock())
    state = {
        "restored_at": None if case == "pending-restore" else RECOVERY_TIME,
        "approved_at": RECOVERY_TIME if case == "completed-review" else None,
    }
    review = SimpleNamespace(audit_journal_sha256=RECOVERY_HASH)
    erasures, audio, receipts = object(), object(), object()
    build = Mock(return_value=engine)
    sessions = Mock(return_value=Mock(return_value=nullcontext(session)))
    metadata = AsyncMock(return_value=None if case == "missing-restore" else state)
    check_readiness = AsyncMock()
    migrate = SimpleNamespace(wait=AsyncMock(return_value=int(case == "migration-failure")))
    start_migration = AsyncMock(return_value=migrate)
    load = Mock(return_value=(review, erasures, audio, RECOVERY_HASH))
    coverage = Mock()
    checked_receipts = Mock(return_value=receipts)
    reconcile = AsyncMock()
    receipt_store = AsyncMock()
    check_erasures = AsyncMock()
    check_audit = AsyncMock()
    check_audio = AsyncMock()
    for name, mock in {
        "build_engine": build,
        "build_sessionmaker": sessions,
        "require_recovery_approval": check_readiness,
        "_quarantine": metadata,
        "_load_evidence": load,
        "_validate_coverage": coverage,
        "_validated_receipts": checked_receipts,
        "_reconcile_erasures": reconcile,
        "_restore_receipts": receipt_store,
        "_check_erasures": check_erasures,
        "_check_audit": check_audit,
        "_check_audio": check_audio,
    }.items():
        monkeypatch.setattr(recovery, name, mock)
    monkeypatch.setattr(config, "settings", settings)
    monkeypatch.setattr(asyncio, "create_subprocess_exec", start_migration)

    if message is None:
        await recovery._offline_recovery(command, directory)
    else:
        with pytest.raises(recovery.RecoveryRefusal) as refusal:
            await recovery._offline_recovery(command, directory)
        assert str(refusal.value) == message

    if case.startswith("sqlite"):
        build.assert_not_called()
    else:
        build.assert_called_once_with(url, idle_in_transaction_timeout_ms=0)
        engine.dispose.assert_awaited_once_with()
        if case == "check":
            check_readiness.assert_awaited_once_with(connection)
        if case in {"check", "busy"}:
            metadata.assert_not_awaited()
        else:
            metadata.assert_awaited_once_with(connection, lock=True)
    if case in {"migration", "migration-failure"}:
        start_migration.assert_awaited_once_with(sys.executable, "-m", "alembic", "upgrade", "head")
        migrate.wait.assert_awaited_once_with()
    else:
        start_migration.assert_not_awaited()
    if case in {"revision-mismatch", "reconcile", "review-record"}:
        assert connection.scalar.await_count == 2
        assert str(connection.scalar.await_args_list[0].args[0]) == "SELECT pg_try_advisory_xact_lock(727273)"
        assert (
            str(connection.scalar.await_args.args[0]) == "SELECT version_num FROM alembic_version"
        )
    if case in {"reconcile", "review-record"}:
        load.assert_called_once_with(directory)
        coverage.assert_called_once_with(state, review, erasures)
        checked_receipts.assert_called_once_with(settings, erasures)
        receipt_store.assert_awaited_once_with(
            session, receipts, verify_only=case == "review-record"
        )
    if case == "reconcile":
        reconcile.assert_awaited_once_with(session, settings, erasures)
    if case == "review-record":
        check_erasures.assert_awaited_once_with(session, erasures)
        check_audit.assert_awaited_once_with(session, settings, RECOVERY_HASH)
        check_audio.assert_awaited_once_with(session, settings, audio)
        assert connection.execute.await_count == 1
        statement, values = connection.execute.await_args.args
        assert str(statement) == (
            "UPDATE mindpattern_recovery.quarantine SET approved_at = clock_timestamp(), "
            "evidence_sha256 = :digest WHERE id = 1"
        )
        assert values == {"digest": RECOVERY_HASH}
    else:
        connection.execute.assert_not_awaited()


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

    # The stage SQL grants quarantine visibility to the four Compose logins.
    # This independent recovery test runs as its disposable DB administrator:
    # use inert grant targets where the cluster has not provisioned those roles.
    from provision_db_roles import CREDENTIALS

    created_roles = []
    try:
        async with engine.begin() as connection:
            missing = [
                role for role in CREDENTIALS
                if not await connection.scalar(
                    text("SELECT EXISTS (SELECT FROM pg_roles WHERE rolname=:role)"),
                    {"role": role},
                )
            ]
            for role in missing:
                await connection.execute(text(f"CREATE ROLE {role} NOLOGIN"))
        created_roles = missing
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
                "-v",
                f"snapshot_started={int(datetime.strptime(archive.removeprefix('mindpattern-').removesuffix('.dump.enc'), '%Y%m%dT%H%M%SZ').replace(tzinfo=UTC).timestamp())}",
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
        async with engine.begin() as connection:
            for role in created_roles:
                await connection.execute(text(f"DROP ROLE {role}"))
        await engine.dispose()
