import { afterEach, beforeEach, expect, it, vi } from "vitest";
import storage from "./helpers/storageMock";
import * as keychain from "./helpers/keychainMock";
import * as fs from "./helpers/expoFsMock";
import { api, canonicalOrigin, DEFAULT_BASE_URL, OriginPinnedError } from "../src/api/client";
import { secureStore, retireLegacyDeviceKey, setSecureStoreBackend } from "../src/secureStore";
import { accountStorageKey } from "../src/accountStorage";
import { crisisDialogShownOn, migrateLegacyDialogStates, recordCrisisDialogShown } from "../src/crisisDialog";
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
it("removes old share-sheet copies from Documents and preserves the durable encrypted take", async () => {
  const dir = fs.documentDirectory + "mindpattern-audio/scope/";
  const share = fs.cacheDirectory + "mindpattern-share/scope/" + "b".repeat(64) + "/123-" + "a".repeat(32) + ".json";
  fs.__seedFile(dir + "take.enc"); fs.__seedFile(dir + "exports/old.json"); fs.__seedFile(share);
  await scrubAudioShares();
  expect(fs.__hasFile(dir + "take.enc")).toBe(true);
  expect(fs.__hasFile(dir + "exports/old.json")).toBe(false);
  expect(fs.__hasFile(share)).toBe(false);
});
