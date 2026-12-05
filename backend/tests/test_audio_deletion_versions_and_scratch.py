"""Physical retention of provider versions and interrupted local audio writes."""

import asyncio
import os
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.services import audio_store
from app.services.audio_store import AudioStoreError, LocalAudioStore, S3AudioStore


@pytest.mark.parametrize("state", ["Enabled", "Suspended"])
async def test_versioned_s3_deletion_and_inventory_include_invisible_versions(state):
    key = "audio/a.enc"
    neighbor = key + ".other"
    versions = [
        (key, "v1", "Versions"),
        (key, "null", "Versions"),
        (key, "deleted", "DeleteMarkers"),
        (neighbor, "v2", "Versions"),
    ]
    modified = datetime.now(timezone.utc)
    refused = True

    class Client:
        def get_bucket_versioning(self, **kwargs):
            return {"Status": state}

        def list_object_versions(self, Bucket, Prefix, MaxKeys, KeyMarker=None):
            selected = sorted(
                (k, v, g)
                for k, v, g in versions
                if k.startswith(Prefix) and (not KeyMarker or k > KeyMarker)
            )
            response = {"IsTruncated": len(selected) > MaxKeys}
            for k, v, group in selected[:MaxKeys]:
                response.setdefault(group, []).append(
                    {"Key": k, "VersionId": v, "LastModified": modified}
                )
            return response

        def delete_objects(self, Bucket, Delete):
            errors = []
            for record in Delete["Objects"]:
                assert record["Key"] == key
                if refused and record["VersionId"] == "v1":
                    errors.append({"Code": "AccessDenied"})
                else:
                    versions[:] = [v for v in versions if v[:2] != (key, record["VersionId"])]
            return {"Errors": errors}

    store = S3AudioStore("synthetic-bucket")
    store._client = Client()
    assert await store.inventory_page(after_key=None, limit=2) == ([(key, modified)], key)
    assert await store.inventory_page(after_key=key, limit=2) == ([(neighbor, modified)], None)
    with pytest.raises(AudioStoreError):
        await store.delete(key)
    assert [(v[0], v[1]) for v in versions] == [(key, "v1"), (neighbor, "v2")]
    refused = False
    await store.delete(key)
    await store.delete(key)
    assert versions == [(neighbor, "v2", "Versions")]


@pytest.mark.parametrize("remaining_group", ["Versions", "DeleteMarkers"])
async def test_versioned_s3_removes_at_most_one_batch_before_confirming_exact_erasure(
    remaining_group,
):
    key = "audio/a.enc"
    versions = [f"v{i}" for i in range(101)]
    calls = []

    class Client:
        def get_bucket_versioning(self, *, Bucket):
            return {"Status": "Enabled"}

        def list_object_versions(self, *, Bucket, Prefix, MaxKeys):
            assert Bucket == "recordings" and Prefix == key
            calls.append(MaxKeys)
            rows = [{"Key": key, "VersionId": version} for version in versions]
            rows.append({"Key": key + ".neighbor", "VersionId": "other"})
            return {remaining_group: rows[:MaxKeys], "IsTruncated": len(rows) > MaxKeys}

        def delete_objects(self, *, Bucket, Delete):
            assert Bucket == "recordings" and Delete["Quiet"] is True
            for item in Delete["Objects"]:
                assert item["Key"] == key
                versions.remove(item["VersionId"])
            return {}

    store = S3AudioStore("recordings")
    store._client = Client()
    with pytest.raises(AudioStoreError, match="^object-store delete failed$"):
        await store.delete(key)
    assert versions == ["v100"] and calls == [100, 1]
    await store.delete(key)
    assert versions == [] and calls == [100, 1, 100, 1]


async def test_versioned_s3_does_not_acknowledge_a_provider_refusal():
    key = "audio/a.enc"

    class Client:
        def __init__(self):
            self.list_calls = 0

        def get_bucket_versioning(self, *, Bucket):
            return {"Status": "Enabled"}

        def list_object_versions(self, *, Bucket, Prefix, MaxKeys):
            self.list_calls += 1
            if self.list_calls == 1:
                return {"Versions": [{"Key": key, "VersionId": "retired"}]}
            return {}

        def delete_objects(self, *, Bucket, Delete):
            return {"Errors": [{"Key": key, "VersionId": "retired", "Code": "AccessDenied"}]}

    store = S3AudioStore("recordings")
    store._client = Client()
    with pytest.raises(AudioStoreError, match="^object-store delete failed$"):
        await store.delete(key)
    assert store._client.list_calls == 1


async def test_versioned_s3_inventory_uses_oldest_copy_of_each_recording():
    recent = datetime(2026, 10, 5, tzinfo=timezone.utc)
    older = recent - timedelta(days=31)

    class Client:
        def get_bucket_versioning(self, *, Bucket):
            return {"Status": "Enabled"}

        def list_object_versions(self, *, Bucket, Prefix, MaxKeys):
            return {
                "Versions": [{"Key": "audio/a.enc", "LastModified": recent}],
                "DeleteMarkers": [
                    {"Key": "audio/a.enc", "LastModified": older},
                    {"Key": "audio/b.enc", "LastModified": recent},
                ],
            }

    store = S3AudioStore("recordings")
    store._client = Client()
    assert await store.inventory_page(after_key=None, limit=4) == (
        [("audio/a.enc", older), ("audio/b.enc", recent)],
        None,
    )


async def test_local_inventory_cleans_only_stale_inactive_generated_scratch(tmp_path, monkeypatch):
    store = LocalAudioStore(str(tmp_path / "recordings"))
    directory = store.root / "audio" / ("a" * 32)
    directory.mkdir(parents=True)

    def scratch(character):
        return directory / (character * 32 + ".enc." + "e" * 32 + ".tmp")

    stale, live, recent = [scratch(c) for c in "bcd"]
    unrelated = directory / "operator.tmp"
    for path in [stale, live, recent, unrelated]:
        path.write_bytes(b"synthetic ciphertext")
    now = int(time.time())
    monkeypatch.setattr(audio_store, "time", SimpleNamespace(time=lambda: now))
    aged = now - 3600.5
    for path in [stale, live, unrelated]:
        os.utime(path, (aged, aged))
    os.utime(recent, (now - 3600, now - 3600))
    destination = tmp_path / "external"
    destination.write_bytes(b"unrelated")
    link = scratch("f")
    link.symlink_to(destination)
    store._active_writes.add(live)
    try:
        assert await store.inventory_page(after_key=None, limit=4) == ([], None)
    finally:
        store._active_writes.discard(live)
    assert not stale.exists()
    assert all(p.exists() for p in (live, recent, unrelated, link, destination))


async def test_local_directory_survives_a_writer_between_reservation_and_write(
    tmp_path, monkeypatch
):
    store = LocalAudioStore(str(tmp_path))
    key = "audio/" + "a" * 32 + "/" + "b" * 32 + ".enc"
    final = store.root / key
    final.parent.mkdir(parents=True)
    stale = final.parent / ("c" * 32 + ".enc." + "d" * 32 + ".tmp")
    stale.write_bytes(b"synthetic old scratch")
    aged = time.time() - store._SCRATCH_GRACE_SECONDS - 1
    os.utime(stale, (aged, aged))
    entered, release = threading.Event(), threading.Event()
    write = Path.write_bytes

    def delayed(path, data):
        entered.set()
        if not release.wait(5):
            raise TimeoutError("synthetic writer was not released")
        return write(path, data)

    monkeypatch.setattr(Path, "write_bytes", delayed)
    worker = asyncio.create_task(store.put(key, b"synthetic live recording"))
    try:
        assert await asyncio.to_thread(entered.wait, 3)
        assert await store.inventory_page(after_key=None, limit=4) == ([], None)
        assert not stale.exists()
        assert final.parent.is_dir()
    finally:
        release.set()
        await worker
    assert await store.get(key) == b"synthetic live recording"
