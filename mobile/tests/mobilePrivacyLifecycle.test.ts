import { afterEach, beforeEach, expect, it, vi } from "vitest";
import storage from "./helpers/storageMock";
import * as keychain from "./helpers/keychainMock";
import * as fs from "./helpers/expoFsMock";
import { api, canonicalOrigin, DEFAULT_BASE_URL, OriginPinnedError } from "../src/api/client";
import { secureStore, retireLegacyDeviceKey, setSecureStoreBackend } from "../src/secureStore";
import { accountStorageKey } from "../src/accountStorage";
import { crisisDialogShownOn, initializeDialogState, migrateLegacyDialogStates, recordCrisisDialogShown } from "../src/crisisDialog";
import { scrubAudioShares } from "../src/audio/shareScratch";
import { __resetLocalKeyLifecycleForTests } from "../src/localWriteGuard";

const owner = "a".repeat(32);
beforeEach(() => {
  vi.restoreAllMocks(); storage.__reset(); keychain.__reset(); fs.__resetFiles();
  setSecureStoreBackend(null); __resetLocalKeyLifecycleForTests();
});
afterEach(() => { vi.unstubAllGlobals(); });

it("binds the issued bearer to its dispatch origin and refuses a changed destination before transport", async () => {
  const issuing = "https://first.invalid", changed = "https://second.invalid";
  await storage.setItem("@mindpattern/base_url", issuing);
  const response = new Response(JSON.stringify({ token: "synthetic", user_id: owner, issuedAtOrigin: changed }));
  Object.defineProperty(response, "url", { value: issuing });
  const transport = vi.fn(async () => response);
  vi.stubGlobal("fetch", transport);
  const session = await api.login("synthetic", "synthetic-proof");
  expect(session.issuedAtOrigin).toBe(issuing);
  await api.setSession(session.token, owner, "synthetic", { issuedAtOrigin: session.issuedAtOrigin });
  await storage.setItem("@mindpattern/base_url", changed);
  transport.mockClear();
  await expect(api.openProcessingSession("synthetic-key")).rejects.toBeInstanceOf(OriginPinnedError);
  await expect(api.meta()).rejects.toBeInstanceOf(OriginPinnedError);
  expect(transport).not.toHaveBeenCalled();
  expect(await api.isLoggedIn()).toBe(false);
  expect(await secureStore.getItem("@mindpattern/token")).toBeNull();
});
it("waits for a renewed same-account credential before attaching a bearer", async () => {
  await api.setSession("old", owner, "synthetic");
  let resume!: () => void, entered!: () => void;
  const paused = new Promise<void>(resolve => { resume = resolve; });
  const clearing = new Promise<void>(resolve => { entered = resolve; });
  const remove = secureStore.removeItem.bind(secureStore);
  vi.spyOn(secureStore, "removeItem").mockImplementation(async key => {
    await remove(key);
    if (key === "@mindpattern/token") { entered(); await paused; }
  });
  const transport = vi.fn(async () => new Response("{}"));
  vi.stubGlobal("fetch", transport);
  const renewal = api.setSession("renewed", owner, "synthetic");
  await clearing;
  const request = api.questionToday();
  try { expect(transport).not.toHaveBeenCalled(); } finally { resume(); }
  await renewal;
  await request;
  expect(new Headers(vi.mocked(fetch).mock.calls[0]![1]?.headers).get("Authorization")).toBe("Bearer renewed");
});
it("declines to install a token delivered by a server that is no longer selected", async () => {
  await expect(api.setSession("synthetic", owner, "synthetic", { issuedAtOrigin: "https://previous.invalid" })).rejects.toBeInstanceOf(OriginPinnedError);
  expect(await api.isLoggedIn()).toBe(false);
});
it("resumes legacy device-key removal after a durable native write and process restart", async () => {
  const slot = "@mindpattern/device_k";
  const copied = Buffer.alloc(32, 9).toString("base64");
  await storage.setItem(slot, copied);
  const remove = storage.removeItem;
  const fault = vi.spyOn(storage, "removeItem").mockImplementationOnce(async () => { throw new Error("temporary cleanup failure"); });
  await expect(retireLegacyDeviceKey()).rejects.toThrow("temporary cleanup");
  expect(await keychain.getGenericPassword({ service: "com.mindpattern.session-device-key.v1" })).toMatchObject({ password: copied });
  expect(await storage.getItem(slot)).toBe(copied);
  fault.mockImplementation(remove); setSecureStoreBackend(null);
  await retireLegacyDeviceKey();
  expect(await storage.getItem(slot)).toBeNull();
  await secureStore.setItem("check", "value"); setSecureStoreBackend(null);
  expect(await secureStore.getItem("check")).toBe("value");
});
it("keeps both trigger values inside identically sized ciphertext and migrates historical names", async () => {
  const date = "2026-12-04";
  await api.setSession("fixture", owner, "synthetic", { issuedAtOrigin: canonicalOrigin(DEFAULT_BASE_URL) });
  const keys = [...await storage.getAllKeys()].sort();
  const initial = (await storage.getItem(accountStorageKey.uiState(owner)))!;
  await recordCrisisDialogShown(owner, date, "phq9-item9");
  expect([...await storage.getAllKeys()].sort()).toEqual(keys);
  const endorsed = (await storage.getItem(accountStorageKey.uiState(owner)))!;
  expect(endorsed.length).toBe(initial.length);
  expect(endorsed).not.toContain(date);
  await secureStore.setItem(accountStorageKey.crisisJournal(owner), date);
  await migrateLegacyDialogStates();
  expect(await crisisDialogShownOn(owner, date)).toBe(true);
  expect(await crisisDialogShownOn(owner, date, "phq9-item9")).toBe(true);
  expect(await storage.getItem(accountStorageKey.crisisJournal(owner))).toBeNull();
});

it.each([{ malformed: "prefix 2026-12-04" }, { malformed: "2026-12-04 suffix" }, { malformed: ["2026-12-04"] }])(
  "keeps a malformed historical prompt date out of the combined preference (%j)",
  async ({ malformed }) => {
    const key = accountStorageKey.uiState(owner);
    await secureStore.setItem(key, JSON.stringify({ journal: malformed, "phq9-item9": "2026-12-03" }));

    await recordCrisisDialogShown(owner, "2026-12-05", "phq9-item9");
    expect(JSON.parse((await secureStore.getItem(key))!)).toEqual({
      journal: "0000-00-00",
      "phq9-item9": "2026-12-05",
    });
  },
);

it("preserves existing per-trigger prompt dates when boot initializes local preferences", async () => {
  const key = accountStorageKey.uiState(owner);
  await recordCrisisDialogShown(owner, "2026-12-04", "journal");
  await recordCrisisDialogShown(owner, "2026-12-03", "phq9-item9");
  const installed = await storage.getItem(key);

  await initializeDialogState(owner);
  expect(await storage.getItem(key)).toBe(installed);
  expect(await crisisDialogShownOn(owner, "2026-12-04", "journal")).toBe(true);
  expect(await crisisDialogShownOn(owner, "2026-12-03", "phq9-item9")).toBe(true);
});

it("repairs a null historical prompt preference when a new trigger is recorded", async () => {
  const key = accountStorageKey.uiState(owner);
  const day = "2026-12-04";
  await recordCrisisDialogShown(owner, day, "journal");
  await secureStore.setItem(key, "null");
  expect(await crisisDialogShownOn(owner, day, "journal")).toBe(false);

  await recordCrisisDialogShown(owner, day, "phq9-item9");
  expect(JSON.parse((await secureStore.getItem(key))!)).toEqual({ journal: "0000-00-00", "phq9-item9": day });
});

it("reads each legacy prompt trigger before a combined preference exists", async () => {
  const journal = "2026-12-04", checkIn = "2026-12-05";
  await secureStore.setItem(accountStorageKey.crisisJournal(owner), journal);
  await secureStore.setItem(accountStorageKey.crisisItem9(owner), checkIn);

  expect(await crisisDialogShownOn(owner, journal, "journal")).toBe(true);
  expect(await crisisDialogShownOn(owner, checkIn, "phq9-item9")).toBe(true);
  expect(await crisisDialogShownOn(owner, checkIn, "journal")).toBe(false);
  expect(await crisisDialogShownOn(owner, journal, "phq9-item9")).toBe(false);
  expect(await storage.getItem(accountStorageKey.uiState(owner))).toBeNull();
});

it("retires migrated legacy prompts and leaves another account's existing preference untouched", async () => {
  const other = "b".repeat(32);
  const currentDay = "2026-12-04", olderDay = "2026-12-03";
  await recordCrisisDialogShown(owner, currentDay, "journal");
  await recordCrisisDialogShown(other, currentDay, "phq9-item9");
  const unrelated = await storage.getItem(accountStorageKey.uiState(other));
  await secureStore.setItem(accountStorageKey.crisisJournal(owner), olderDay);
  await secureStore.setItem(accountStorageKey.crisisItem9(owner), olderDay);

  await migrateLegacyDialogStates();

  expect(await crisisDialogShownOn(owner, currentDay, "journal")).toBe(true);
  expect(await crisisDialogShownOn(owner, olderDay, "phq9-item9")).toBe(true);
  expect(await storage.getItem(accountStorageKey.crisisJournal(owner))).toBeNull();
  expect(await storage.getItem(accountStorageKey.crisisItem9(owner))).toBeNull();
  expect(await storage.getItem(accountStorageKey.uiState(other))).toBe(unrelated);
});

it("migrates an installed prompt when another account's current preference is unreadable", async () => {
  const day = "2026-12-04";
  const unrelated = accountStorageKey.uiState("b".repeat(32));
  await secureStore.setItem(unrelated, "unreadable historical preference");
  await initializeDialogState(owner);
  const legacy = accountStorageKey.crisisItem9(owner);
  await secureStore.setItem(legacy, day);

  await expect(migrateLegacyDialogStates()).resolves.toBeUndefined();
  expect(await crisisDialogShownOn(owner, day, "phq9-item9")).toBe(true);
  expect(await secureStore.getItem(legacy)).toBeNull();
  expect(await secureStore.getItem(unrelated)).toBe("unreadable historical preference");
});

it("continues other installed prompt migrations after an account's legacy migration fails", async () => {
  const day = "2026-12-04", other = "b".repeat(32);
  const damaged = accountStorageKey.uiState(other);
  const failedLegacy = accountStorageKey.crisisJournal(other);
  const currentLegacy = accountStorageKey.crisisItem9(owner);
  await secureStore.setItem(damaged, "unreadable historical preference");
  await secureStore.setItem(failedLegacy, day);
  await initializeDialogState(owner);
  await secureStore.setItem(currentLegacy, day);

  await expect(migrateLegacyDialogStates()).rejects.toBeInstanceOf(SyntaxError);
  expect(await secureStore.getItem(damaged)).toBe("unreadable historical preference");
  expect(await secureStore.getItem(failedLegacy)).toBe(day);
  expect(await secureStore.getItem(currentLegacy)).toBeNull();
  expect(await crisisDialogShownOn(owner, day, "phq9-item9")).toBe(true);
});

it("leaves both prompt records recoverable when legacy inventory cannot be verified", async () => {
  const day = "2026-12-04";
  await initializeDialogState(owner);
  const combined = accountStorageKey.uiState(owner);
  const legacy = accountStorageKey.crisisItem9(owner);
  const before = await storage.getItem(combined);
  await secureStore.setItem(legacy, day);
  const read = storage.getItem;
  const unavailable = vi.spyOn(storage, "getItem").mockImplementation(async key => {
    if (key === accountStorageKey.crisisJournal(owner)) throw new Error("Legacy prompt inventory unavailable");
    return read(key);
  });

  try {
    await expect(migrateLegacyDialogStates()).rejects.toThrow("Legacy prompt inventory unavailable");
  } finally {
    unavailable.mockRestore();
  }
  expect(await storage.getItem(combined)).toBe(before);
  expect(await secureStore.getItem(legacy)).toBe(day);
});

it("records a prompt even when a second native read of an absent legacy slot would fail", async () => {
  const missing = accountStorageKey.crisisJournal(owner);
  const read = storage.getItem;
  let checked = false;
  const unavailable = vi.spyOn(storage, "getItem").mockImplementation(async key => {
    if (key === missing) {
      if (checked) throw new Error("An absent historical slot cannot be opened");
      checked = true;
    }
    return read(key);
  });
  const remove = vi.spyOn(storage, "multiRemove");
  const day = "2026-12-04";
  try {
    await recordCrisisDialogShown(owner, day, "phq9-item9");
  } finally {
    unavailable.mockRestore();
  }
  expect(await secureStore.getItem(accountStorageKey.uiState(owner))).not.toBeNull();
  expect(await crisisDialogShownOn(owner, day, "phq9-item9")).toBe(true);
  expect(remove).not.toHaveBeenCalled();
});

it("keeps the persisted combined preference when a legacy slot was retired during migration inventory", async () => {
  const day = "2026-12-04";
  await recordCrisisDialogShown(owner, day);
  const combined = accountStorageKey.uiState(owner);
  const legacy = accountStorageKey.crisisItem9(owner);
  const before = await storage.getItem(combined);
  await secureStore.setItem(legacy, day);
  const keys = storage.getAllKeys;
  vi.spyOn(storage, "getAllKeys").mockImplementationOnce(async () => {
    const inventory = await keys();
    await storage.removeItem(legacy);
    return inventory;
  });

  await migrateLegacyDialogStates();
  expect(await storage.getItem(combined)).toBe(before);
});

it("removes old share-sheet copies from Documents and preserves the durable encrypted take", async () => {
  const dir = fs.documentDirectory + "mindpattern-audio/scope/";
  const share = fs.cacheDirectory + "mindpattern-share/scope/" + "b".repeat(64) + "/123-" + "a".repeat(32) + ".json";
  fs.__seedFile(dir + "take.enc"); fs.__seedFile(dir + "exports/old.json"); fs.__seedFile(share);
  await scrubAudioShares();
  expect(fs.__hasFile(dir + "take.enc")).toBe(true);
  expect(fs.__hasFile(dir + "exports/old.json")).toBe(false);
  expect(fs.__hasFile(share)).toBe(false);
});
