"""Compatibility with persisted local-audio inventory data across a restart."""

import sqlite3

import pytest

from app.services.audio_store import AudioStoreError, LocalAudioStore


@pytest.mark.asyncio
async def test_deleting_restarted_audio_removes_its_persisted_inventory_identity(tmp_path):
    # A fixture in the released on-disk format, independent of whichever index
    # name the implementation currently chooses. Such files survive upgrades
    # and process restarts alongside the account's encrypted audio objects.
    owner = "a" * 32
    key = f"audio/{owner}/{'b' * 32}.enc"
    audio = tmp_path / key
    audio.parent.mkdir(parents=True)
    audio.write_bytes(b"opaque historical encrypted audio")
    with sqlite3.connect(tmp_path / ".mindpattern-audio-inventory.sqlite3") as connection:
        connection.executescript(
            "CREATE TABLE manifest_meta (singleton INTEGER PRIMARY KEY "
            "CHECK (singleton = 1), generation INTEGER NOT NULL);"
            "INSERT INTO manifest_meta VALUES (1, 0);"
            "CREATE TABLE manifest_objects (object_key TEXT PRIMARY KEY, "
            "modified_ns INTEGER NOT NULL, seen_generation INTEGER NOT NULL);"
        )
        connection.execute(
            "INSERT INTO manifest_objects VALUES (?, ?, 0)",
            (key, audio.stat().st_mtime_ns),
        )

    store = LocalAudioStore(str(tmp_path))
    assert await store.get(key) == b"opaque historical encrypted audio"
    objects, cursor = await store.inventory_page(after_key=None, limit=10)
    assert [item[0] for item in objects] == [key] and cursor is None
    await store.delete(key)
    with pytest.raises(AudioStoreError, match="object missing"):
        await store.get(key)
    assert not audio.parent.exists()
    assert await store.inventory_page(after_key=None, limit=10) == ([], None)

    # Erasure must remove live inventory records that still identify the
    # retired account, including data already present before this restart.
    inventories = 0
    for candidate in tmp_path.iterdir():
        if not candidate.is_file() or candidate.read_bytes()[:16] != b"SQLite format 3\0":
            continue
        with sqlite3.connect(candidate) as connection:
            names = {row[0] for row in connection.execute("SELECT name FROM sqlite_master")}
            if "manifest_objects" not in names:
                continue
            inventories += 1
            assert connection.execute(
                "SELECT COUNT(*) FROM manifest_objects WHERE object_key = ?", (key,)
            ).fetchone() == (0,)
    assert inventories >= 1


@pytest.mark.parametrize("index_failure", ("missing", "corrupt"))
async def test_live_audio_inventory_resumes_after_the_derived_index_is_lost(
    tmp_path, index_failure
):
    store = LocalAudioStore(str(tmp_path))
    owner = "a" * 32
    keys = [f"audio/{owner}/{index:032x}.enc" for index in range(3)]
    for key in keys:
        await store.put(key, b"opaque recording" + key.encode())

    first, cursor = await store.inventory_page(after_key=None, limit=1)
    assert [key for key, _ in first] == [keys[0]] and cursor == keys[0]

    inventory = tmp_path / ".mindpattern-audio-inventory.sqlite3"
    if index_failure == "missing":
        inventory.unlink()
    else:
        inventory.write_bytes(b"incomplete local index")

    remaining, cursor = await store.inventory_page(after_key=cursor, limit=2)
    assert [key for key, _ in remaining] == keys[1:] and cursor is None
    for key in keys:
        assert await store.get(key) == b"opaque recording" + key.encode()


@pytest.mark.parametrize("persistent", [False, True])
async def test_audio_inventory_rechecks_integrity_after_a_page_read_error(
    tmp_path, monkeypatch, persistent
):
    store = LocalAudioStore(str(tmp_path))
    first_key, restored = "audio/a.enc", "audio/z.enc"
    await store.put(first_key, b"ciphertext")
    _, cursor = await store.inventory_page(after_key=None, limit=10)
    assert cursor is None

    connect = sqlite3.connect
    read_failed = False
    integrity_inspected = False

    class FailingPageRead:
        def __init__(self, connection):
            self.connection = connection

        def __enter__(self):
            return self.connection.__enter__()

        def __exit__(self, *args):
            return self.connection.__exit__(*args)

        def __getattr__(self, name):
            return getattr(self.connection, name)

        def execute(self, statement, parameters=()):
            nonlocal read_failed, integrity_inspected
            if persistent and read_failed and statement == "PRAGMA quick_check":
                if not integrity_inspected:
                    integrity_inspected = True
                    return self.connection.execute("SELECT 'damaged SQLite page'")
            if "SELECT object_key, modified_ns" in statement and (
                not read_failed or (persistent and not integrity_inspected)
            ):
                read_failed = True
                error = sqlite3.DatabaseError("damaged SQLite page")
                error.sqlite_errorcode = sqlite3.SQLITE_CORRUPT
                raise error
            return self.connection.execute(statement, parameters)

    monkeypatch.setattr(
        sqlite3, "connect", lambda *args, **kwargs: FailingPageRead(connect(*args, **kwargs))
    )
    with pytest.raises(AudioStoreError, match="^local audio inventory failed$"):
        await store.inventory_page(after_key=first_key, limit=10)

    (tmp_path / restored).write_bytes(b"restored opaque recording")
    page, cursor = await store.inventory_page(after_key=first_key, limit=10)
    assert [key for key, _ in page] == [restored] and cursor is None
    assert await store.get(restored) == b"restored opaque recording"
