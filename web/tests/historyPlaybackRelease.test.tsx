import { Session } from "node:inspector/promises";
import { setImmediate as nextTurn } from "node:timers/promises";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { api, listEntriesWalk } from "../src/api/client";
import { encryptAudio, encryptEntry } from "../src/crypto/patient";
import { t } from "../src/strings";
import { vault } from "../src/vault";
import { HistoryView } from "../src/views/History";
import { installSession, resetTestState } from "./helpers/api";
import { press, render, textOf, waitForResult } from "./helpers/rtr";

const observation = vi.hoisted(() => ({ handle: undefined as WeakRef<object> | undefined }));

vi.mock("../src/audio/player", async importOriginal => {
  const original = await importOriginal<typeof import("../src/audio/player")>();
  return {
    ...original,
    async playAttachment(...args: Parameters<typeof original.playAttachment>) {
      const playback = await original.playAttachment(...args);
      observation.handle = new WeakRef(playback);
      return playback;
    },
  };
});

vi.mock("../src/api/client", async importOriginal => {
  const original = await importOriginal<typeof import("../src/api/client")>();
  return { ...original, listEntriesWalk: vi.fn(original.listEntriesWalk) };
});

afterEach(() => {
  observation.handle = undefined;
  vi.restoreAllMocks();
  resetTestState();
});

it("releases the stopped recording handle while the patient continues using History", async () => {
  resetTestState();
  const owner = "history-playback-owner";
  const entryId = "recorded-journal";
  const key = new Uint8Array(32).fill(7);
  installSession(owner);
  vault.unlock({ dataKey: key.slice(), authKey: new Uint8Array(32).fill(4) }, owner);
  const recordedAt = new Date();
  const expiresAt = new Date(recordedAt.getTime() + 86_400_000).toISOString();
  const writing = await encryptEntry(key, owner, entryId, "Recorded journal", recordedAt.toISOString(), null, {}, 1);
  const audio = await encryptAudio(key, owner, entryId, new Uint8Array([3, 5, 7]));
  vi.mocked(listEntriesWalk).mockResolvedValue([{
    id: "stored-writing", client_entry_id: entryId, blob: writing.blobB64, content_version: 1,
    entry_date: recordedAt.toISOString().slice(0, 10), received_at: recordedAt.toISOString(),
    audio: { attachment_id: "recording-one", expires_at: expiresAt },
  }]);
  vi.spyOn(api, "fetchAudioAttachment").mockResolvedValue({
    id: "recording-one", client_entry_id: entryId, blob: audio.blobB64, mime_type: "audio/webm",
    duration_seconds: 3, size_bytes: Buffer.from(audio.blobB64, "base64").byteLength,
    created_at: recordedAt.toISOString(), expires_at: expiresAt,
  });
  const revoked = vi.spyOn(URL, "revokeObjectURL");
  const root = await render(<HistoryView />);
  const inspector = new Session();
  inspector.connect();
  try {
    await waitForResult(() => textOf(root).includes(t("history.playRecording")), "playable recording");
    await press(root, t("history.playRecording"));
    await waitForResult(() => root.root.findAllByType("audio").length === 1, "the mounted audio element");
    const url = root.root.findByType("audio").props.src as string;
    const handle = observation.handle;
    expect(handle).toBeDefined();
    await nextTurn();
    await inspector.post("HeapProfiler.collectGarbage");
    expect(handle!.deref()).toBeDefined();

    await press(root, t("history.stopRecording"));
    expect(root.root.findAllByType("audio")).toHaveLength(0);
    expect(revoked).toHaveBeenCalledWith(url);
    // Two real navigation updates retire React's preceding committed render while the same view stays open.
    for (const key of ["history.prevMonth", "history.nextMonth"]) {
      await act(async () => { root.root.findByProps({ "aria-label": t(key) }).props.onClick(); });
    }
    const unowned = new WeakRef({});
    await nextTurn();
    await inspector.post("HeapProfiler.collectGarbage");
    expect(unowned.deref()).toBeUndefined();
    expect(handle!.deref()).toBeUndefined();
  } finally {
    inspector.disconnect();
    await act(async () => root.unmount());
  }
});
