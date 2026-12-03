// @vitest-environment jsdom
import { webcrypto } from "node:crypto";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HistoryView } from "../src/views/History";
import { api, clearSession, type ListedEntry } from "../src/api/client";
import * as patient from "../src/crypto/patient";
import * as versions from "../src/entryVersions";
import * as crisis from "../src/crisisDetect";
import { crisisDialogShownOn, sweepLegacyCrisisStamps } from "../src/crisisDialog";
import { setKvBackendForTests } from "../src/kvstore";
import { t } from "../src/strings";
import { vault } from "../src/vault";
import { installSession, memoryKvBackend, resetTestState } from "./helpers/api";

const owner = "history-overlapping-commits";
const reference = new Uint8Array(32).fill(67);
const sensitiveText = "I want to kill myself";
let root: Root;
let host: HTMLDivElement;

function latch() {
  let open!: () => void;
  const wait = new Promise<void>(done => { open = done; });
  return { open, wait };
}
async function until(ready: () => boolean, description: string) {
  const limit = Date.now() + 3500;
  while (!ready()) {
    if (Date.now() >= limit) throw new Error("Fixture did not reach " + description);
    await act(async () => { await new Promise(done => setTimeout(done, 4)); });
  }
}
function button(parent: ParentNode, label: string) {
  const result = [...parent.querySelectorAll("button")].find(item => item.textContent === label);
  if (!result || result.disabled) throw new Error("Fixture requires a connected enabled button: " + label);
  return result;
}
async function row(id: string, text: string, version = 1): Promise<ListedEntry> {
  const { blobB64 } = await patient.encryptEntry(reference, owner, id, text, "2026-09-16T12:00:00Z", 0, undefined, version);
  return { id, client_entry_id: id, blob: blobB64, entry_date: "2026-09-16", received_at: "2026-09-16T12:00:00Z", content_version: version };
}
beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  resetTestState();
  installSession(owner);
  vault.unlock({ authKey: reference.slice(), dataKey: reference.slice() }, owner);
  sweepLegacyCrisisStamps(); // The app shell runs its legacy sweep at mount.
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const checkpoints = ["server page", "browser yield", "version receipt", "mood receipt", "server failure"] as const;
for (const checkpoint of checkpoints) {
  it("keeps the newer History refresh authoritative after an older " + checkpoint, async () => {
    const edit = await row("edit", "Writing to edit");
    const remove = await row("remove", "Writing to delete");
    const older = await row("older", "Earlier server snapshot");
    const newer = await row("newer", "Newer server snapshot");
    const firstSnapshot = checkpoint === "browser yield"
      ? [...await Promise.all(Array.from({ length: 25 }, (_, index) => row("page-" + index, "Page entry " + index))), older]
      : [older];
    const olderGate = latch(), newerGate = latch(), updateAck = latch(), deleteAck = latch();
    let reads = 0, blocked = false, held = false, moodReads = 0;
    let removedKey: Uint8Array | undefined;
    const hold = async () => { held = true; blocked = true; await olderGate.wait; };
    const backend = memoryKvBackend();
    const nativeGet = backend.getItem.bind(backend);
    backend.getItem = async key => {
      if (key === "mindpattern.moodlog." + owner) {
        moodReads++;
        if (reads === 2 && checkpoint === "mood receipt" && !held) await hold();
      }
      return nativeGet(key);
    };
    const nativeSet = backend.setItem.bind(backend);
    backend.setItem = async (...args) => {
      if (reads === 2 && checkpoint === "version receipt" && !held && args[0] === "mindpattern.entryVersions." + owner) await hold();
      return nativeSet(...args);
    };
    setKvBackendForTests(backend);
    vi.stubGlobal("requestIdleCallback", (fn: () => void) => {
      if (reads === 2 && checkpoint === "browser yield" && !held) void hold().then(fn);
      else queueMicrotask(fn);
      return 1;
    });
    vi.spyOn(api, "listEntriesPage").mockImplementation(async () => {
      const count = ++reads;
      if (count === 1) return { entries: [edit, remove], nextOffset: null };
      if (count === 2) {
        if (checkpoint === "server page" || checkpoint === "server failure") await hold();
        if (checkpoint === "server failure") throw new Error("Retired History response failed");
        return { entries: firstSnapshot, nextOffset: null };
      }
      await newerGate.wait;
      return { entries: [newer], nextOffset: null };
    });
    const update = vi.spyOn(api, "updateEntry").mockImplementation(async () => { await updateAck.wait; return { id: edit.id }; });
    const deletion = vi.spyOn(api, "deleteEntry").mockImplementation(async () => { await deleteAck.wait; return null; });
    const forget = versions.forgetEntryVersion;
    vi.spyOn(versions, "forgetEntryVersion").mockImplementation((user, key, id) => {
      removedKey = key;
      return forget(user, key, id);
    });
    try {
      await act(async () => root.render(<HistoryView />));
      await until(() => host.querySelectorAll("article").length === 2, "original entries");
      const [first, second] = host.querySelectorAll("article");
      await act(async () => button(second!, t("common.delete")).click());
      await act(async () => button(first!, t("history.edit")).click());
      const save = button(host, t("history.saveEdit"));
      const confirm = button(second!, t("common.deletePermanently"));
      // Both requests come from connected native controls for different entries.
      // Neither completion is delivered until both actual producers have started.
      save.click();
      confirm.click();
      await until(() => update.mock.calls.length === 1 && deletion.mock.calls.length === 1, "the two independent commits");
      deleteAck.open();
      await until(() => blocked, "the older " + checkpoint);
      updateAck.open();
      await until(() => reads === 3, "a new refresh for the acknowledged edit");
      const beforeResume = moodReads;
      olderGate.open();
      await until(() => Boolean(removedKey?.every(byte => byte === 0)), "completion and erasure of the older delete operation");
      expect(host.textContent).not.toContain("Earlier server snapshot");
      expect(host.textContent).not.toContain("Retired History response failed");
      if (checkpoint === "server page" || checkpoint === "browser yield") {
        expect(await versions.knownEntryVersion(owner, reference, older.client_entry_id)).toBeNull();
        expect((await versions.entryV2Bindings(owner, reference)).has(older.client_entry_id)).toBe(false);
      }
      if (checkpoint === "version receipt") expect(moodReads).toBe(beforeResume);
      newerGate.open();
      await until(() => host.textContent!.includes("Newer server snapshot"), "the authoritative entries");
    } finally {
      olderGate.open(); newerGate.open(); updateAck.open(); deleteAck.open();
    }
  });
}

it("releases a saved edit without analyzing its journal text after the session ends during refresh", async () => {
  const original = await row("edit", sensitiveText);
  const reload = latch();
  let reads = 0;
  vi.spyOn(api, "listEntriesPage").mockImplementation(async () => {
    if (++reads > 1) await reload.wait;
    return { entries: [original], nextOffset: null };
  });
  vi.spyOn(api, "updateEntry").mockResolvedValue({ id: original.id });
  const evaluate = vi.spyOn(crisis, "detectCrisisLanguage");
  const encrypt = patient.encryptEntry;
  let editingKey: Uint8Array | undefined;
  vi.spyOn(patient, "encryptEntry").mockImplementation((...args) => { editingKey = args[0]; return encrypt(...args); });
  try {
    await act(async () => root.render(<HistoryView />));
    await until(() => host.querySelectorAll("article").length === 1, "the editable entry");
    await act(async () => button(host, t("history.edit")).click());
    await act(async () => button(host, t("history.saveEdit")).click());
    await until(() => reads === 2, "post-commit reload");
    clearSession(); vault.lock(); reload.open();
    await until(() => Boolean(editingKey?.every(byte => byte === 0)), "the retired edit's key erasure");
    expect(evaluate).not.toHaveBeenCalledWith(sensitiveText);
    expect(host.textContent).not.toContain(t("entry.crisisPromptTitle"));
    expect(await crisisDialogShownOn(owner, "2026-09-16")).toBe(false);
  } finally { reload.open(); }
});

for (const rows of [0, 1]) {
  it("ignores the original binding receipt after logout with " + rows + " listed rows", async () => {
    const listed = rows ? [await row("delayed-binding", "Retired encrypted writing")] : [];
    const backend = memoryKvBackend(), nativeGet = backend.getItem.bind(backend);
    const delivered = latch(), release = latch();
    let pendingBindingRead = false;
    backend.getItem = async key => {
      if (key === "mindpattern.entryV2Bound." + owner) {
        pendingBindingRead = true;
        await release.wait;
      }
      return nativeGet(key);
    };
    setKvBackendForTests(backend);
    vi.spyOn(api, "listEntriesPage").mockResolvedValue({ entries: listed, nextOffset: null });
    const readBindings = versions.entryV2Bindings;
    vi.spyOn(versions, "entryV2Bindings").mockImplementation((...args) => {
      const reading = readBindings(...args);
      void reading.then(delivered.open, delivered.open);
      return reading;
    });
    const decode = vi.spyOn(patient, "decryptEntry");
    try {
      await act(async () => root.render(<HistoryView />));
      await until(() => pendingBindingRead, "the genuine encrypted binding lookup");
      clearSession();
      vault.lock();
      release.open();
      await act(async () => { await delivered.wait; });
      expect(decode).not.toHaveBeenCalled();
      expect(host.querySelectorAll("article")).toHaveLength(0);
      expect(await versions.knownEntryVersion(owner, reference, "delayed-binding")).toBeNull();
    } finally { release.open(); }
  });
}
