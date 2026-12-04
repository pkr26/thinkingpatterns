"""Native owned filesystem refusal reports exactly one deferred audio object."""

import logging
import os
import time
import uuid
from datetime import timedelta

import pytest

from app.models import AudioAttachment, utcnow
from app.security import crypto
from app.services.audio_store import (
    AudioStoreError,
    LocalAudioStore,
    audio_deletion_backlog,
    drain_audio_deletions,
    new_storage_key,
    reconcile_audio_inventory,
    storage_locator,
)
from tests.helpers import ClientEmulator


@pytest.mark.asyncio
@pytest.mark.parametrize("restore_metadata", [False, True])
async def test_native_owned_audio_delete_refusal_reports_one_deferred_object(
    app, client, settings, tmp_path, caplog, restore_metadata
):
    assert os.geteuid() != 0, "This native permission profile requires an ordinary process owner"
    settings.audio_local_dir = str(tmp_path / "owned-audio-store")
    store = LocalAudioStore(settings.audio_local_dir)
    owner = ClientEmulator("audio-retry-owner", "synthetic-password")
    await owner.register(client)
    key = new_storage_key(owner.user_id)
    blob = crypto.encrypt(os.urandom(32), b"native opaque audio", b"native-audio-fixture")
    await store.put(key, blob)
    path = store.root / key
    cutoff_age = (settings.audio_lifecycle_ceiling_days or settings.audio_retention_days + 1) + 2
    old = time.time() - cutoff_age * 86_400
    os.utime(path, (old, old))
    # Only this fixture's own directory is made non-writable. Inventory can
    # read it, while unlink uses the actual native filesystem refusal.
    path.parent.chmod(0o500)
    try:
        with pytest.raises(AudioStoreError):
            await store.delete(key)
        assert path.is_file()
        caplog.set_level(logging.WARNING, logger="mindpattern.audio_store")
        async with app.state.sessionmaker() as session:
            assert await reconcile_audio_inventory(session, store, settings) == 0
        warnings = [
            record
            for record in caplog.records
            if record.name == "mindpattern.audio_store"
            and record.msg.startswith("audio lifecycle reconciliation deferred")
        ]
        assert len(warnings) == 1
        assert warnings[0].args == (1, "AudioStoreError")
        assert key not in warnings[0].getMessage()
        assert path.read_bytes() == blob
        async with app.state.sessionmaker() as session:
            assert await reconcile_audio_inventory(session, store, settings) == 0
            assert (await audio_deletion_backlog(session))[0] == 1
    finally:
        path.parent.chmod(0o700)

    async with app.state.sessionmaker() as session:
        if restore_metadata:
            session.add(
                AudioAttachment(
                    user_id=owner.user_id,
                    client_entry_id=uuid.uuid4().hex,
                    backend=store.backend,
                    storage_key=key,
                    storage_locator=storage_locator(store),
                    size_bytes=len(blob),
                    mime_type="audio/mp4",
                    duration_seconds=1,
                    expires_at=utcnow() + timedelta(days=1),
                )
            )
            await session.commit()
        assert await drain_audio_deletions(session, settings) == 1
        assert (await audio_deletion_backlog(session))[0] == 0
    if restore_metadata:
        assert await store.get(key) == blob
    else:
        assert not path.exists()
