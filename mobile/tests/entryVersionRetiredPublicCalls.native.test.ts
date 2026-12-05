import crypto from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import storage from "./helpers/storageMock";
import { runTestControl } from "./helpers/testControl";
import { accountStorageKey } from "../src/accountStorage";
import { buildAad, encrypt } from "../src/crypto/envelope";
import {
  __resetLocalKeyLifecycleForTests,
  changeLocalSessionOwner,
  installLocalDataKey,
  waitLocalWriteCommits,
} from "../src/localWriteGuard";
import {
  forgetAllEntryVersions,
  forgetEntryVersion,
  isV2Bound,
  knownEntryVersion,
  noteV2Bound,
  observeEntryVersions,
  rebindEntryVersions,
  resetEntryVersionMirrors,
} from "../src/entryVersions";

type SettledCall = { status: "fulfilled"; value: void } | { status: "rejected"; reason: unknown };
let ownedKeys: Buffer[] = [];
function ownedKey(byte: number): Buffer {
  const key = Buffer.alloc(32, byte);
  ownedKeys.push(key);
  return key;
}
function openOwner(key: Buffer): string {
  const user = crypto.randomBytes(16).toString("hex");
  changeLocalSessionOwner(user);
  installLocalDataKey(user, key);
  return user;
}
function settle(operation: Promise<void>): Promise<SettledCall> {
  // Attach both outcomes immediately; observe the actual settled public CALL,
  // without polling a completed flag, checking an error copy, or counting turns.
  return operation.then<SettledCall, SettledCall>(
    value => ({ status: "fulfilled", value }),
    reason => ({ status: "rejected", reason }),
  );
}

beforeEach(() => {
  vi.restoreAllMocks();
  storage.__reset();
  runTestControl(__resetLocalKeyLifecycleForTests);
  runTestControl(resetEntryVersionMirrors);
  ownedKeys = [];
});
afterEach(async () => {
  await waitLocalWriteCommits();
  vi.restoreAllMocks();
  runTestControl(resetEntryVersionMirrors);
  runTestControl(__resetLocalKeyLifecycleForTests);
  for (const key of ownedKeys) key.fill(0);
  ownedKeys = [];
});

it("leaves unreadable retained version storage intact when no entry mark can be removed", async () => {
  const key = ownedKey(63), user = openOwner(key);
  const slot = accountStorageKey.entryVersions(user);
  await storage.setItem(slot, "unreadable installed version checkpoint");

  await forgetEntryVersion(user, key, "entry-without-readable-mark");

  expect(await storage.getItem(slot)).toBe("unreadable installed version checkpoint");
});

it("retains unseen durable entry marks through a native read outage and merges later observations", async () => {
  const key = ownedKey(64), user = openOwner(key);
  const versions = accountStorageKey.entryVersions(user), bindings = accountStorageKey.entryV2Bound(user);
  const earlier = "retained-entry", latest = "observed-during-outage";
  await observeEntryVersions(user, key, [{ clientEntryId: earlier, contentVersion: 8 }]);
  await noteV2Bound(user, key, earlier);
  const durableVersions = await storage.getItem(versions);
  const durableBindings = await storage.getItem(bindings);
  runTestControl(resetEntryVersionMirrors);
  const read = storage.getItem;
  const outage = vi.spyOn(storage, "getItem").mockImplementation(async slot => {
    if (slot === versions || slot === bindings) throw new Error("Native entry checkpoint read unavailable");
    return read(slot);
  });

  try {
    await observeEntryVersions(user, key, [{ clientEntryId: latest, contentVersion: 4 }]);
    await noteV2Bound(user, key, latest);
    expect(await knownEntryVersion(user, key, latest)).toBe(4);
    expect(await isV2Bound(user, key, latest)).toBe(true);
  } finally {
    outage.mockRestore();
  }
  expect(await storage.getItem(versions)).toBe(durableVersions);
  expect(await storage.getItem(bindings)).toBe(durableBindings);

  await observeEntryVersions(user, key, [{ clientEntryId: latest, contentVersion: 4 }]);
  await noteV2Bound(user, key, latest);
  runTestControl(resetEntryVersionMirrors);
  expect(await knownEntryVersion(user, key, earlier)).toBe(8);
  expect(await knownEntryVersion(user, key, latest)).toBe(4);
  expect(await isV2Bound(user, key, earlier)).toBe(true);
  expect(await isV2Bound(user, key, latest)).toBe(true);
});

it("defers an entry deletion during a native read outage without dropping other entries", async () => {
  const key = ownedKey(69), user = openOwner(key);
  const slots = [accountStorageKey.entryVersions(user), accountStorageKey.entryV2Bound(user)];
  const deleted = "removed-during-outage", retained = "unseen-retained-entry";
  await observeEntryVersions(user, key, [
    { clientEntryId: deleted, contentVersion: 9 },
    { clientEntryId: retained, contentVersion: 6 },
  ]);
  await noteV2Bound(user, key, deleted);
  await noteV2Bound(user, key, retained);
  const before = await Promise.all(slots.map(slot => storage.getItem(slot)));
  runTestControl(resetEntryVersionMirrors);
  const read = storage.getItem;
  const outage = vi.spyOn(storage, "getItem").mockImplementation(async slot => {
    if (slots.includes(slot)) throw new Error("Native entry checkpoint read unavailable");
    return read(slot);
  });

  try {
    await observeEntryVersions(user, key, [{ clientEntryId: deleted, contentVersion: 9 }]);
    await noteV2Bound(user, key, deleted);
    await forgetEntryVersion(user, key, deleted);
    expect(await knownEntryVersion(user, key, deleted)).toBeNull();
    expect(await isV2Bound(user, key, deleted)).toBe(false);
  } finally {
    outage.mockRestore();
  }
  expect(await Promise.all(slots.map(slot => storage.getItem(slot)))).toEqual(before);

  await forgetEntryVersion(user, key, deleted);
  runTestControl(resetEntryVersionMirrors);
  expect(await knownEntryVersion(user, key, deleted)).toBeNull();
  expect(await isV2Bound(user, key, deleted)).toBe(false);
  expect(await knownEntryVersion(user, key, retained)).toBe(6);
  expect(await isV2Bound(user, key, retained)).toBe(true);
});

it.each(["version", "binding"] as const)("preserves both old-key entry checkpoints when native rebind cannot read the %s slot", async unavailable => {
  const oldKey = ownedKey(66), newKey = ownedKey(68), user = openOwner(oldKey);
  const slots = [accountStorageKey.entryVersions(user), accountStorageKey.entryV2Bound(user)];
  await observeEntryVersions(user, oldKey, [{ clientEntryId: "kept-on-rebind-failure", contentVersion: 8 }]);
  await noteV2Bound(user, oldKey, "kept-on-rebind-failure");
  const before = await Promise.all(slots.map(slot => storage.getItem(slot)));
  installLocalDataKey(user, newKey);
  runTestControl(resetEntryVersionMirrors);
  const read = storage.getItem;
  const failedSlot = unavailable === "version" ? slots[0] : slots[1];
  const outage = vi.spyOn(storage, "getItem").mockImplementation(async slot => {
    if (slot === failedSlot) throw new Error("Native entry checkpoint read unavailable");
    return read(slot);
  });

  try {
    await expect(rebindEntryVersions(user, oldKey, newKey)).rejects.toThrow("Native entry checkpoint read unavailable");
  } finally {
    outage.mockRestore();
  }
  expect(await Promise.all(slots.map(slot => storage.getItem(slot)))).toEqual(before);
});

it("persists unchanged process observations when the native checkpoint slots return empty", async () => {
  const key = ownedKey(72), user = openOwner(key), entry = "recovered-checkpoint";
  const row = { clientEntryId: entry, contentVersion: 8 };
  await observeEntryVersions(user, key, [row]);
  await noteV2Bound(user, key, entry);
  await storage.multiRemove([accountStorageKey.entryVersions(user), accountStorageKey.entryV2Bound(user)]);

  expect(await observeEntryVersions(user, key, [row])).toEqual({ rolledBack: [], advanced: false });
  await noteV2Bound(user, key, entry);
  runTestControl(resetEntryVersionMirrors);

  expect(await knownEntryVersion(user, key, entry)).toBe(8);
  expect(await isV2Bound(user, key, entry)).toBe(true);
});

it("commits recovered entry checkpoints even when record counts stay the same", async () => {
  const key = ownedKey(74), user = openOwner(key);
  const earlier = "revised-entry", removed = "old-binding", newest = "new-binding";
  const slots = [accountStorageKey.entryVersions(user), accountStorageKey.entryV2Bound(user)];
  await observeEntryVersions(user, key, [{ clientEntryId: earlier, contentVersion: 3 }]);
  await noteV2Bound(user, key, earlier);
  await noteV2Bound(user, key, removed);
  runTestControl(resetEntryVersionMirrors);
  const read = storage.getItem;
  const outage = vi.spyOn(storage, "getItem").mockImplementation(async slot => {
    if (slots.includes(slot)) throw new Error("Native entry checkpoint read unavailable");
    return read(slot);
  });
  try {
    await observeEntryVersions(user, key, [{ clientEntryId: earlier, contentVersion: 5 }]);
    await forgetEntryVersion(user, key, removed);
    await noteV2Bound(user, key, newest);
  } finally {
    outage.mockRestore();
  }

  await observeEntryVersions(user, key, [{ clientEntryId: earlier, contentVersion: 5 }]);
  await noteV2Bound(user, key, newest);
  runTestControl(resetEntryVersionMirrors);

  expect(await knownEntryVersion(user, key, earlier)).toBe(5);
  expect(await isV2Bound(user, key, earlier)).toBe(true);
  expect(await isV2Bound(user, key, newest)).toBe(true);
  expect(await isV2Bound(user, key, removed)).toBe(false);
});

it("leaves absent native checkpoints untouched when no entry marks changed", async () => {
  const key = ownedKey(75), user = openOwner(key);
  const remove = vi.spyOn(storage, "removeItem");

  expect(await observeEntryVersions(user, key, [])).toEqual({ rolledBack: [], advanced: false });
  await forgetEntryVersion(user, key, "absent-entry");

  expect(remove).not.toHaveBeenCalled();
});

it("ignores an unsupported stored version without rewriting an unchanged checkpoint", async () => {
  const key = ownedKey(76), user = openOwner(key), slot = accountStorageKey.entryVersions(user);
  const plaintext = Buffer.from(JSON.stringify({ "old-entry": 0, "current-entry": 8 }));
  const retained = encrypt(key, plaintext, buildAad("entry-versions", user)).toString("base64");
  plaintext.fill(0);
  await storage.setItem(slot, retained);

  await observeEntryVersions(user, key, [{ clientEntryId: "current-entry", contentVersion: 8 }]);

  expect(await knownEntryVersion(user, key, "old-entry")).toBeNull();
  expect(await storage.getItem(slot)).toBe(retained);
});

it("clears each available entry checkpoint even when the other native removal fails", async () => {
  const key = ownedKey(70), user = openOwner(key), entry = "retired-entry";
  const versions = accountStorageKey.entryVersions(user), bindings = accountStorageKey.entryV2Bound(user);
  await observeEntryVersions(user, key, [{ clientEntryId: entry, contentVersion: 5 }]);
  await noteV2Bound(user, key, entry);
  const versionCheckpoint = await storage.getItem(versions);
  const remove = storage.removeItem;
  const unavailable = vi.spyOn(storage, "removeItem").mockImplementation(async slot => {
    if (slot === versions) throw new Error("Native version checkpoint deletion unavailable");
    await remove(slot);
  });

  try {
    await forgetAllEntryVersions(user);

    expect(await storage.getItem(bindings)).toBeNull();
    expect(await storage.getItem(versions)).toBe(versionCheckpoint);
  } finally {
    unavailable.mockRestore();
  }
  await forgetAllEntryVersions(user);
  expect(await storage.getItem(versions)).toBeNull();
});

it("keeps a recreated entry's version when a previously admitted deletion finally reads its binding", async () => {
  const key = ownedKey(65), user = openOwner(key), entry = "recreated-entry";
  await observeEntryVersions(user, key, [{ clientEntryId: entry, contentVersion: 5 }]);
  await noteV2Bound(user, key, entry);
  const binding = accountStorageKey.entryV2Bound(user);
  const read = storage.getItem;
  let notify!: () => void;
  let release!: () => void;
  let first = true;
  const started = new Promise<void>(resolve => { notify = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(storage, "getItem").mockImplementation(async slot => {
    const value = await read(slot);
    if (slot === binding && first) {
      first = false;
      notify();
      await held;
    }
    return value;
  });
  const earlier = forgetEntryVersion(user, key, entry);
  try {
    await Promise.race([started, earlier.then(() => { throw new Error("Native binding read was never admitted"); })]);
    await forgetEntryVersion(user, key, entry);
    expect(await knownEntryVersion(user, key, entry)).toBeNull();
    await observeEntryVersions(user, key, [{ clientEntryId: entry, contentVersion: 1 }]);
    await noteV2Bound(user, key, entry);
    release();
    await earlier;

    expect(await knownEntryVersion(user, key, entry)).toBe(1);
    expect(await isV2Bound(user, key, entry)).toBe(true);
  } finally {
    release();
    await earlier;
  }
});

it("an admitted entry deletion acknowledges the reset that retires its remaining binding work", async () => {
  const key = ownedKey(67), user = openOwner(key), entry = "retired-forget-entry";
  expect(await observeEntryVersions(user, key, [{ clientEntryId: entry, contentVersion: 8 }]))
    .toEqual({ rolledBack: [], advanced: true });
  await noteV2Bound(user, key, entry);
  expect(await isV2Bound(user, key, entry)).toBe(true);

  const slot = "mindpattern.entryVersions." + user;
  const nativeRemove = storage.removeItem.bind(storage);
  let release!: () => void, admitted!: () => void, held = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { admitted = resolve; });
  const remove = vi.spyOn(storage, "removeItem").mockImplementation(async name => {
    if (name === slot && !held) { held = true; admitted(); await gate; }
    await nativeRemove(name);
  });
  let deleting: Promise<void> | undefined, erasing: Promise<void> | undefined;
  try {
    deleting = forgetEntryVersion(user, key, entry);
    const outcome = settle(deleting);
    // This is the real remove admitted after the initial permit/generation
    // checks. Holding the initial read would retire at an earlier permit check.
    await Promise.race([entered, deleting]);
    changeLocalSessionOwner(null);
    erasing = forgetAllEntryVersions(user);
    // The reset is queued behind the admitted removal, so release before awaiting it.
    release();
    await erasing;
    const settled = await outcome;
    await waitLocalWriteCommits(user);
    expect(settled).toEqual({ status: "fulfilled", value: undefined });
  } finally {
    release();
    await Promise.allSettled([deleting, erasing]);
    await waitLocalWriteCommits(user);
    remove.mockRestore();
  }
});

it("a rebind whose initial read crosses owner retirement rejects after the completed entry reset", async () => {
  const oldKey = ownedKey(71), newKey = ownedKey(73), user = openOwner(oldKey);
  expect(await observeEntryVersions(user, oldKey, [{ clientEntryId: "retired-rebind-entry", contentVersion: 8 }]))
    .toEqual({ rolledBack: [], advanced: true });
  installLocalDataKey(user, newKey);

  const slot = "mindpattern.entryVersions." + user;
  const nativeRead = storage.getItem.bind(storage);
  let release!: () => void, admitted!: () => void, held = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { admitted = resolve; });
  const read = vi.spyOn(storage, "getItem").mockImplementation(async name => {
    const snapshot = await nativeRead(name);
    if (name === slot && !held) { held = true; admitted(); await gate; }
    return snapshot;
  });
  let rebinding: Promise<void> | undefined, erasing: Promise<void> | undefined;
  try {
    rebinding = rebindEntryVersions(user, oldKey, newKey);
    const outcome = settle(rebinding);
    // Both source and the targeted removed check reach this genuine initial read.
    await Promise.race([entered, rebinding]);
    changeLocalSessionOwner(null);
    erasing = forgetAllEntryVersions(user);
    // No write was admitted by rebind yet, so physical erasure can finish while
    // its old native read snapshot is held. All key buffers remain owned/stable.
    await erasing;
    release();
    const settled = await outcome;
    await waitLocalWriteCommits(user);
    expect(settled.status).toBe("rejected");
  } finally {
    release();
    await Promise.allSettled([rebinding, erasing]);
    await waitLocalWriteCommits(user);
    read.mockRestore();
  }
});
