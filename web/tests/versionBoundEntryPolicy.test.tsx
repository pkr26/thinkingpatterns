import { afterEach, expect, it, vi } from "vitest";
import * as client from "../src/api/client";
import * as core from "../src/crypto/core";
import * as patient from "../src/crypto/patient";
import { entryV2Bindings, resetEntryVersionMirrors } from "../src/entryVersions";
import { setKvBackendForTests } from "../src/kvstore";
import { t } from "../src/strings";
import { vault } from "../src/vault";
import { HistoryView } from "../src/views/History";
import { installSession, resetTestState } from "./helpers/api";
import { press, render, textOf, typeArea, waitForResult } from "./helpers/rtr";

const key = new Uint8Array(new ArrayBuffer(32)).fill(19);
const owner = "entry-policy-owner";
const id = "journal-entry";
const date = "2026-10-05T12:00:00Z";

afterEach(() => {
  vi.restoreAllMocks();
  setKvBackendForTests(null);
});

it.each([undefined, 0, -1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
  "requires an authenticated version before calling the cipher for a known version-bound entry (%s)",
  async version => {
    const decrypt = vi.spyOn(core, "decrypt");
    const onV2Bound = vi.fn();
    await expect(patient.decryptEntry(key, owner, id, "", version, { forbidLegacyAad: true, onV2Bound }))
      .rejects.toBeInstanceOf(core.TamperError);
    expect(decrypt).not.toHaveBeenCalled();
    expect(onV2Bound).not.toHaveBeenCalled();
  },
);

it("still opens older unmarked entries and authenticates marked entries with a valid version", async () => {
  const legacy = await patient.encryptEntry(key, owner, id, "Older journal", date, null);
  expect((await patient.decryptEntry(key, owner, id, legacy.blobB64)).text).toBe("Older journal");
  const marked = await patient.encryptEntry(key, owner, id, "Current journal", date, null, undefined, 2);
  const onV2Bound = vi.fn();
  expect((await patient.decryptEntry(key, owner, id, marked.blobB64, 2, { forbidLegacyAad: true, onV2Bound })).text).toBe("Current journal");
  expect(onV2Bound).toHaveBeenCalledOnce();
});

async function entry(text: string, version: number, versionBound: boolean): Promise<client.ListedEntry> {
  const encrypted = await patient.encryptEntry(key, owner, id, text, date, null, undefined, versionBound ? version : undefined);
  return { id: "server-entry", client_entry_id: id, entry_date: date.slice(0,10), received_at: date, content_version: version, blob: encrypted.blobB64 };
}

function installHistory(onRead?: (key: string) => void) {
  resetTestState();
  resetEntryVersionMirrors();
  const records = new Map<string, string>();
  setKvBackendForTests({
    getItem: async k => { onRead?.(k); return records.get(k) ?? null; },
    setItem: async (k, v) => { records.set(k, v); },
    removeItem: async k => { records.delete(k); },
  });
  installSession(owner);
  vault.unlock({ authKey: key.slice(), dataKey: key.slice() }, owner);
}

it.each([true, false])("preserves the entry binding policy through a version conflict (already marked: %s)", async previouslyMarked => {
  installHistory();
  const first = await entry("First saved journal", 1, previouslyMarked);
  const second = await entry("Updated on another device", 2, true);
  vi.spyOn(client, "listEntriesWalk").mockResolvedValue([first]);
  vi.spyOn(client.api, "updateEntry").mockRejectedValue(new client.ApiError(409, "Concurrent edit", "version_conflict"));
  vi.spyOn(client.api, "getEntry").mockResolvedValue(second);
  const root = await render(<HistoryView />);
  await waitForResult(() => textOf(root).includes("First saved journal"), "original journal entry");
  expect((await entryV2Bindings(owner, key)).has(id)).toBe(previouslyMarked);

  const opened = vi.spyOn(patient, "decryptEntry");
  await press(root, t("history.edit"));
  await typeArea(root, t("history.yourEntry"), "My journal edit");
  await press(root, t("history.saveEdit"));
  await waitForResult(() => textOf(root).includes("Updated on another device"), "authenticated competing version");
  expect((await entryV2Bindings(owner, key)).has(id)).toBe(true);
  expect(opened.mock.calls.find(call => call[3] === second.blob)?.[5]?.forbidLegacyAad).toBe(previouslyMarked);
});

it("finishes a retired conflict refresh without reading its account's local journal storage", async () => {
  let retired = false;
  const lateReads: string[] = [];
  installHistory(storageKey => { if (retired) lateReads.push(storageKey); });
  const first = await entry("My current journal", 1, true);
  const second = await entry("An updated journal", 2, true);
  vi.spyOn(client, "listEntriesWalk").mockResolvedValue([first]);
  vi.spyOn(client.api, "updateEntry").mockRejectedValue(new client.ApiError(409, "Concurrent edit", "version_conflict"));
  vi.spyOn(client.api, "getEntry").mockImplementation(async () => {
    client.clearSession();
    retired = true;
    return second;
  });
  const root = await render(<HistoryView />);
  await waitForResult(() => textOf(root).includes("My current journal"), "original journal entry");
  const encrypted = vi.spyOn(patient, "encryptEntry");
  await press(root, t("history.edit"));
  await typeArea(root, t("history.yourEntry"), "A local edit");
  await press(root, t("history.saveEdit"));
  await waitForResult(() => {
    const editKey = encrypted.mock.calls[0]?.[0];
    return retired && editKey !== undefined && editKey.every(byte => byte === 0);
  }, "completion and key cleanup of the retired edit");
  expect(lateReads).toEqual([]);
  expect(textOf(root)).not.toContain("An updated journal");
});
