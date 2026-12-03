import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { eraseDeletedAccountLocals, retryPendingAccountErasures } from "../src/accountErasure";
import { accountStorageKey } from "../src/accountStorage";
import { api, canonicalOrigin, getBaseUrl } from "../src/api/client";
import { __resetLocalKeyLifecycleForTests } from "../src/localRekey";
import * as native from "../src/nativeFeatures";
import { emptySafetyPlan, loadSafetyPlan, saveSafetyPlan } from "../src/safetyPlan";
import { secureStore, setSecureStoreBackend } from "../src/secureStore";
import storage from "./helpers/storageMock";
import { runTestControl } from "./helpers/testControl";

vi.mock("../src/nativeFeatures", () => ({
  cancelDailyReminder: vi.fn(async () => true),
  cancelMeasureReminder: vi.fn(async () => true),
}));

const USER = "dddddddddddddddddddddddddddddddd";

beforeEach(async () => {
  vi.restoreAllMocks();
  storage.__reset();
  runTestControl(__resetLocalKeyLifecycleForTests);
  runTestControl(setSecureStoreBackend, null);
  vi.mocked(native.cancelDailyReminder).mockResolvedValue(true);
  vi.mocked(native.cancelMeasureReminder).mockResolvedValue(true);
  await api.setSession("active-account-token", USER, "alice");
  vi.mocked(native.cancelDailyReminder).mockClear();
  vi.mocked(native.cancelMeasureReminder).mockClear();
});
afterEach(() => vi.restoreAllMocks());

it("reports both unverified notification cancellations when deleted-session retirement fails", async () => {
  const origin = canonicalOrigin(await getBaseUrl());
  const marker = accountStorageKey.erasure(origin, USER);
  vi.spyOn(api, "retireDeletedSession").mockRejectedValue(new Error("credential storage unavailable"));
  vi.mocked(native.cancelDailyReminder).mockResolvedValue(false);
  vi.mocked(native.cancelMeasureReminder).mockResolvedValue(false);

  const failures = await eraseDeletedAccountLocals(USER, "alice", { origin });

  expect(failures).toEqual(expect.arrayContaining([
    "daily notification", "check-in notification", "deleted-account session",
  ]));
  expect(native.cancelDailyReminder).toHaveBeenCalledTimes(1);
  expect(native.cancelMeasureReminder).toHaveBeenCalledTimes(1);
  expect(await api.getUserId()).toBe(USER);
  expect(JSON.parse((await secureStore.getItem(marker))!)).toEqual({ userId: USER, username: "alice", origin });
});

it("rejects array owners in sealed cleanup checkpoints without erasing the matching active account", async () => {
  const origin = canonicalOrigin(await getBaseUrl());
  const marker = accountStorageKey.erasure(origin, USER);
  const moodSlot = accountStorageKey.moodLog(USER);
  const key = Buffer.alloc(32, 17);
  const plan = { ...emptySafetyPlan(), warningSigns: "My current plan remains available" };
  await storage.setItem(moodSlot, "recoverable current-account journal");
  try {
    await saveSafetyPlan(key, USER, plan);
    for (const invalidOwner of [[USER], [[USER]]]) {
      // Both JSON arrays stringify to the same owner inside a storage key.
      // A matching physical key must not turn a malformed owner into authority.
      const checkpoint = JSON.stringify({ userId: invalidOwner, username: null, origin });
      await secureStore.setItem(marker, checkpoint);

      expect(await retryPendingAccountErasures()).toBe(1);
      expect(await secureStore.getItem(marker)).toBe(checkpoint);
      expect(await api.isLoggedIn()).toBe(true);
      expect(await api.getUserId()).toBe(USER);
      expect(await api.getUsername()).toBe("alice");
      expect(await storage.getItem(moodSlot)).toBe("recoverable current-account journal");
      expect(await loadSafetyPlan(key, USER)).toEqual(plan);
      await expect(saveSafetyPlan(key, USER, plan)).resolves.toBeUndefined();
      await storage.removeItem(marker);
    }
  } finally {
    key.fill(0);
  }
});

it("retains a pending erasure when its native credential read finishes after replacement login", async () => {
  const replacement = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  const origin = canonicalOrigin(await getBaseUrl());
  const moodSlot = accountStorageKey.moodLog(USER);
  const marker = accountStorageKey.erasure(origin, USER);
  await storage.setItem(moodSlot, "[]");

  const read = secureStore.getItem.bind(secureStore);
  let release!: () => void;
  let entered!: () => void;
  let held = false;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const receipt = new Promise<void>(resolve => { release = resolve; });
  const observer = vi.spyOn(secureStore, "getItem").mockImplementation(async slot => {
    const value = await read(slot);
    if (slot === "@mindpattern/user_id" && !held) {
      held = true;
      entered();
      await receipt;
    }
    return value;
  });
  const erasing = eraseDeletedAccountLocals(USER, "alice", { origin });
  let replacing: ReturnType<typeof api.setSession> | undefined;
  try {
    await Promise.race([ready, erasing]);
    expect(held).toBe(true);
    replacing = api.setSession("replacement-session", replacement, "bob");
    release();
    expect(await erasing).toEqual(["account scope changed"]);
    await replacing;

    expect(await api.getUserId()).toBe(replacement);
    expect(await storage.getItem(moodSlot)).toBe("[]");
    expect(JSON.parse((await secureStore.getItem(marker))!)).toEqual({ userId: USER, username: "alice", origin });
    expect(native.cancelDailyReminder).not.toHaveBeenCalled();
    expect(native.cancelMeasureReminder).not.toHaveBeenCalled();
  } finally {
    release();
    await Promise.allSettled([erasing, replacing]);
    observer.mockRestore();
  }
});

it("keeps the active account writable while retrying a checkpoint for a different account", async () => {
  const replacement = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  const key = Buffer.alloc(32, 17);
  const replacementSalt = Buffer.alloc(16, 7).toString("base64");
  await api.setSession("replacement-session", replacement, "alice");
  await api.cacheSalt("alice", replacementSalt);
  const origin = canonicalOrigin(await getBaseUrl());
  const marker = accountStorageKey.erasure(origin, USER);
  await secureStore.setItem(marker, JSON.stringify({ userId: USER, username: "alice", origin }));

  const plan = { ...emptySafetyPlan(), warningSigns: "My active account can save its plan" };
  try {
    await expect(retryPendingAccountErasures()).resolves.toBe(0);
    expect(await secureStore.getItem(marker)).toBeNull();
    expect(await api.getUserId()).toBe(replacement);
    expect(await api.getCachedSalt("alice")).toBe(replacementSalt);
    await expect(saveSafetyPlan(key, replacement, plan)).resolves.toBeUndefined();
    expect(await loadSafetyPlan(key, replacement)).toEqual(plan);
    expect(native.cancelDailyReminder).not.toHaveBeenCalled();
    expect(native.cancelMeasureReminder).not.toHaveBeenCalled();
  } finally {
    key.fill(0);
  }
});

it("retains a checkpoint while the active native account cannot be identified", async () => {
  const origin = canonicalOrigin(await getBaseUrl());
  const marker = accountStorageKey.erasure(origin, USER);
  await api.setSession("replacement-session", "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", "bob");
  await secureStore.setItem(marker, JSON.stringify({ userId: USER, username: "alice", origin }));
  const read = vi.spyOn(api, "getUserId").mockRejectedValue(new Error("Credential storage unavailable"));

  await expect(retryPendingAccountErasures()).resolves.toBe(1);
  expect(await secureStore.getItem(marker)).not.toBeNull();
  expect(native.cancelDailyReminder).not.toHaveBeenCalled();
  expect(native.cancelMeasureReminder).not.toHaveBeenCalled();

  read.mockRestore();
  await expect(retryPendingAccountErasures()).resolves.toBe(0);
  expect(await secureStore.getItem(marker)).toBeNull();
});

it.each(["missing username", "unreadable username", "different username"] as const)(
  "protects the active credential caches during old-account cleanup with a %s",
  async situation => {
    const replacement = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    const origin = canonicalOrigin(await getBaseUrl());
    const checkpoint = accountStorageKey.erasure(origin, USER);
    const aliceSalt = Buffer.alloc(16, 7).toString("base64");
    const bobSalt = Buffer.alloc(16, 8).toString("base64");
    await api.setSession("replacement-session", replacement, situation === "missing username" ? undefined : "bob");
    await api.cacheSalt("alice", aliceSalt);
    await api.cacheSalt("bob", bobSalt);

    const originalRead = storage.getItem.bind(storage);
    if (situation === "unreadable username") {
      vi.spyOn(storage, "getItem").mockImplementation(async slot => {
        if (slot === "@mindpattern/username") throw new Error("native credential read unavailable");
        return originalRead(slot);
      });
    }

    const failures = await eraseDeletedAccountLocals(USER, "alice", { origin });
    if (situation === "different username") {
      expect(failures).toEqual([]);
      expect(await api.getCachedSalt("alice")).toBeNull();
      expect(await secureStore.getItem(checkpoint)).toBeNull();
    } else {
      expect(failures).toEqual(["username cache ownership"]);
      expect(await api.getCachedSalt("alice")).toBe(aliceSalt);
      expect(await secureStore.getItem(checkpoint)).not.toBeNull();
    }
    expect(await api.getCachedSalt("bob")).toBe(bobSalt);
    expect(await api.getUserId()).toBe(replacement);
    expect(native.cancelDailyReminder).not.toHaveBeenCalled();
  },
);

it("keeps the erasure checkpoint and names a failed owner read before deleting any old-account data", async () => {
  const replacement = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  await api.setSession("replacement-session", replacement, "bob");
  const origin = canonicalOrigin(await getBaseUrl());
  const mood = accountStorageKey.moodLog(USER);
  await storage.setItem(mood, "old local mood");
  const originalRead = storage.getItem.bind(storage);
  const unavailable = vi.spyOn(storage, "getItem").mockImplementation(async slot => {
    if (slot === "@mindpattern/user_id") throw new Error("native owner storage unavailable");
    return originalRead(slot);
  });
  try {
    expect(await eraseDeletedAccountLocals(USER, "alice", { origin })).toEqual(["deleted-account session"]);
    expect(await storage.getItem(mood)).toBe("old local mood");
    expect(await secureStore.getItem(accountStorageKey.erasure(origin, USER))).not.toBeNull();
  } finally {
    unavailable.mockRestore();
  }
  expect(await api.getUserId()).toBe(replacement);
});

it("retires an old cleanup between reading the replacement username and admitting file or credential deletion", async () => {
  const firstReplacement = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  const newestOwner = "ffffffffffffffffffffffffffffffff";
  await api.setSession("replacement-session", firstReplacement, "bob");
  const origin = canonicalOrigin(await getBaseUrl());
  const slot = accountStorageKey.moodLog(USER);
  await storage.setItem(slot, "retained old-account data");
  const read = storage.getItem.bind(storage);
  let acknowledge!: () => void;
  let admit!: () => void;
  const entered = new Promise<void>(resolve => { admit = resolve; });
  const held = new Promise<void>(resolve => { acknowledge = resolve; });
  let heldOnce = false;
  const reading = vi.spyOn(storage, "getItem").mockImplementation(async name => {
    const value = await read(name);
    if (name === "@mindpattern/username" && !heldOnce) {
      heldOnce = true;
      admit();
      await held;
    }
    return value;
  });
  const cleanup = eraseDeletedAccountLocals(USER, "alice", { origin });
  try {
    await Promise.race([entered, cleanup]);
    expect(heldOnce).toBe(true);
    await api.setSession("third-session", newestOwner, "chris");
    acknowledge();
    expect(await cleanup).toEqual(["account scope changed"]);
    expect(await storage.getItem(slot)).toBe("retained old-account data");
    expect(await api.getUserId()).toBe(newestOwner);
    expect(await secureStore.getItem(accountStorageKey.erasure(origin, USER))).not.toBeNull();
  } finally {
    acknowledge();
    await cleanup;
    reading.mockRestore();
  }
});

it("retains an unowned retry checkpoint without erasing it as a completed account", async () => {
  await api.clearSession();
  const origin = canonicalOrigin(await getBaseUrl());
  const marker = accountStorageKey.erasure(origin, "");
  await secureStore.setItem(marker, JSON.stringify({ userId: "", username: null, origin }));
  expect(await retryPendingAccountErasures()).toBe(1);
  expect(await secureStore.getItem(marker)).not.toBeNull();
  expect(await api.getUserId()).toBeNull();
  expect(native.cancelDailyReminder).not.toHaveBeenCalled();
  expect(native.cancelMeasureReminder).not.toHaveBeenCalled();
});

it("reports the replaced account scope when the retired session's owner read also fails", async () => {
  const { changeLocalSessionOwner } = await import("../src/localWriteGuard");
  const read = secureStore.getItem.bind(secureStore);
  const remove = secureStore.removeItem.bind(secureStore);
  let tupleRetired = false;
  const removed = vi.spyOn(secureStore, "removeItem").mockImplementation(async slot => {
    await remove(slot);
    if (slot === "@mindpattern/username") tupleRetired = true;
  });
  let admitted!: () => void, fail!: (error: Error) => void;
  const started = new Promise<void>(resolve => { admitted = resolve; });
  const unavailable = new Promise<never>((_resolve, reject) => { fail = reject; });
  const delayed = vi.spyOn(secureStore, "getItem").mockImplementation(async slot => {
    if (tupleRetired && slot === "@mindpattern/user_id") { admitted(); return unavailable; }
    return read(slot);
  });
  const erasure = eraseDeletedAccountLocals(USER, "alice");
  try {
    await Promise.race([started, erasure.then(() => { throw new Error("The held owner read was not reached"); })]);
    changeLocalSessionOwner("replacement-account");
    fail(new Error("Native device owner receipt could not be read"));
    expect(await erasure).toEqual(["account scope changed"]);
    expect(native.cancelDailyReminder).not.toHaveBeenCalled();
  } finally {
    fail(new Error("Release held native owner read"));
    await erasure.catch(() => undefined);
    delayed.mockRestore(); removed.mockRestore();
  }
});

it("erases a nameless old account without migrating a replacement account's native credential record", async () => {
  const replacement = "e".repeat(32);
  await api.setSession("replacement-token", replacement, "bob");
  const usernameSlot = "@mindpattern/username";
  const encoded = JSON.parse((await storage.getItem(usernameSlot))!) as { c: string };
  // This is the supported pre-envelope format: genuine device-encrypted
  // ciphertext, which secureStore transparently rewrites on a username read.
  const legacy = encoded.c;
  await storage.setItem(usernameSlot, legacy);
  const origin = canonicalOrigin(await getBaseUrl());
  const marker = accountStorageKey.erasure(origin, USER);
  await secureStore.setItem(marker, JSON.stringify({ userId: USER, username: null, origin }));

  expect(await retryPendingAccountErasures()).toBe(0);
  expect(await secureStore.getItem(marker)).toBeNull();
  expect(await api.getUserId()).toBe(replacement);
  expect(await storage.getItem(usernameSlot)).toBe(legacy);
  // A subsequent authorized read can still open and migrate the same record.
  expect(await api.getUsername()).toBe("bob");
  expect(await storage.getItem(usernameSlot)).not.toBe(legacy);
});

it("leaves replacement credential bytes alone when an older session-retirement acknowledgment arrives", async () => {
  const replacement = "e".repeat(32);
  const origin = canonicalOrigin(await getBaseUrl());
  const marker = accountStorageKey.erasure(origin, USER);
  const retire = api.retireDeletedSession.bind(api);
  let entered!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(api, "retireDeletedSession").mockImplementationOnce(async owner => {
    await retire(owner);
    entered();
    await held;
  });
  const erasing = eraseDeletedAccountLocals(USER, "alice", { origin });
  try {
    await Promise.race([waiting, erasing]);
    await api.setSession("replacement-bearer", replacement, "bob");
    const slot = "@mindpattern/user_id";
    const { c: legacy } = JSON.parse((await storage.getItem(slot))!) as { c: string };
    await storage.setItem(slot, legacy);
    release();
    expect(await erasing).toEqual(["account scope changed"]);
    expect(await secureStore.getItem(marker)).not.toBeNull();
    expect(await storage.getItem(slot)).toBe(legacy);
    expect(await api.getUserId()).toBe(replacement);
    expect(await storage.getItem(slot)).not.toBe(legacy);
  } finally {
    release();
    await erasing;
  }
});
