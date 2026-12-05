import { afterEach, beforeEach, expect, it, vi } from "vitest";
import storage from "./helpers/storageMock";
import { engine } from "./helpers/nodeEngine";
import { runTestControl } from "./helpers/testControl";
import { accountStorageKey } from "../src/accountStorage";
import {
  __resetLocalKeyLifecycleForTests, changeLocalSessionOwner, installLocalDataKey, markAccountDeleted,
} from "../src/localWriteGuard";
import {
  forgetAllEntryVersions, forgetEntryVersion, noteV2Bound, observeEntryVersions, rebindEntryVersions, resetEntryVersionMirrors,
} from "../src/entryVersions";

const USER = "b".repeat(32), KEY = Buffer.alloc(32, 19);
const turn = () => new Promise<void>(resolve => setImmediate(resolve));
beforeEach(() => {
  storage.__reset(); runTestControl(resetEntryVersionMirrors); runTestControl(__resetLocalKeyLifecycleForTests);
  changeLocalSessionOwner(USER); installLocalDataKey(USER, KEY);
});

it("quietly retires a rebind whose AAD-binding read completes after account deletion and reset", async () => {
  await observeEntryVersions(USER, KEY, [{ clientEntryId: "retired-entry", contentVersion: 8 }]);
  await noteV2Bound(USER, KEY, "retired-entry");
  const slot = accountStorageKey.entryV2Bound(USER);
  const read = storage.getItem.bind(storage);
  let release!: () => void, admitted!: () => void, held = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { admitted = resolve; });
  vi.spyOn(storage, "getItem").mockImplementation(async name => {
    const snapshot = await read(name);
    if (name === slot && !held) { held = true; admitted(); await gate; }
    return snapshot;
  });
  const completing = rebindEntryVersions(USER, KEY, KEY).then(
    () => ({ status: "completed" }),
    error => ({ status: "failed", message: error instanceof Error ? error.message : String(error) }),
  );
  let erasing: Promise<void> | undefined;
  try {
    await Promise.race([entered, completing]);
    expect(held).toBe(true);
    markAccountDeleted(USER);
    erasing = forgetAllEntryVersions(USER);
    await erasing;
    release();
    expect(await completing).toEqual({ status: "completed" });
    expect(await read(accountStorageKey.entryVersions(USER))).toBeNull();
    expect(await read(slot)).toBeNull();
  } finally {
    release();
    await Promise.allSettled([completing, erasing]);
  }
});
afterEach(() => { vi.restoreAllMocks(); runTestControl(resetEntryVersionMirrors); });

it("keeps a replacement reset barrier when an earlier reset tolerates a native deletion failure", async () => {
  const row = [{ clientEntryId: "recreated-entry", contentVersion: 1 }];
  await observeEntryVersions(USER, KEY, [{ clientEntryId: "recreated-entry", contentVersion: 8 }]);
  const slot = accountStorageKey.entryVersions(USER);
  expect(await storage.getItem(slot)).not.toBeNull();
  const remove = storage.removeItem.bind(storage);
  let release!: () => void, admitted!: () => void, deletions = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { admitted = resolve; });
  vi.spyOn(storage, "removeItem").mockImplementation(async name => {
    if (name === slot) {
      const deletion = ++deletions;
      if (deletion === 1) throw new Error("Native deletion temporarily unavailable");
      if (deletion === 2) { admitted(); await gate; }
    }
    await remove(name);
  });
  // Both calls publish their barriers synchronously, before either native
  // deletion settles. Completion of the first must preserve the second.
  const first = forgetAllEntryVersions(USER);
  const second = forgetAllEntryVersions(USER);
  let observing: ReturnType<typeof observeEntryVersions> | undefined;
  try {
    await first;
    await Promise.race([entered, second]);
    expect(deletions).toBe(2);
    observing = observeEntryVersions(USER, KEY, row);
    await turn();
    release(); await second;
    expect(await observing).toEqual({ rolledBack: [], advanced: true });
  } finally {
    release();
    await Promise.allSettled([first, second, observing]);
  }
});

it.each(["rebind", "forget version", "forget binding"] as const)(
  "retires %s before an unavailable native cipher can reject detached guard work",
  async operation => {
    await observeEntryVersions(USER, KEY, [
      { clientEntryId: "retired-entry", contentVersion: 8 },
      { clientEntryId: "other-entry", contentVersion: 3 },
    ]);
    await noteV2Bound(USER, KEY, "retired-entry");
    const slot = operation === "forget binding"
      ? accountStorageKey.entryV2Bound(USER)
      : accountStorageKey.entryVersions(USER);
    const read = storage.getItem.bind(storage);
    let release!: () => void, admitted!: () => void, held = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { admitted = resolve; });
    vi.spyOn(storage, "getItem").mockImplementation(async name => {
      const snapshot = await read(name);
      if (name === slot && !held) { held = true; admitted(); await gate; }
      return snapshot;
    });
    const pending = operation === "rebind"
      ? rebindEntryVersions(USER, KEY, KEY)
      : forgetEntryVersion(USER, KEY, "retired-entry");
    const completing = pending.then(
      () => ({ status: "completed" }),
      error => ({ status: "failed", message: error instanceof Error ? error.message : String(error) }),
    );
    let erasing: Promise<void> | undefined;
    try {
      await Promise.race([entered, completing]);
      expect(held).toBe(true);
      erasing = forgetAllEntryVersions(USER);
      await erasing;
      // The account permit remains current. Only the reset retired this
      // read; obsolete work must finish quietly during a native outage.
      vi.spyOn(engine, "createCipheriv").mockImplementation(() => {
        throw new Error("Native cipher temporarily unavailable");
      });
      release();
      expect(await completing).toEqual({ status: "completed" });
      expect(await read(accountStorageKey.entryVersions(USER))).toBeNull();
      expect(await read(accountStorageKey.entryV2Bound(USER))).toBeNull();
    } finally {
      release();
      await Promise.allSettled([completing, erasing]);
    }
  },
);

it("preserves both deleted entries when a native version read resolves after two deletions", async () => {
  const { knownEntryVersion } = await import("../src/entryVersions");
  const first = "deleted-before-its-neighbor", second = "neighbor-deleted-afterwards";
  await observeEntryVersions(USER, KEY, [{ clientEntryId: first, contentVersion: 7 }, { clientEntryId: second, contentVersion: 5 }]);
  const nativeRead = storage.getItem.bind(storage);
  const slot = accountStorageKey.entryVersions(USER);
  let release!: () => void, admitted!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { admitted = resolve; });
  let hold = true;
  const read = vi.spyOn(storage, "getItem").mockImplementation(async name => {
    const oldBytes = await nativeRead(name);
    if (name === slot && hold) { hold = false; admitted(); await gate; }
    return oldBytes;
  });
  const stale = knownEntryVersion(USER, KEY, first);
  try {
    await Promise.race([started, stale.then(() => { throw new Error("Native version read was never admitted"); })]);
    await forgetEntryVersion(USER, KEY, first);
    await forgetEntryVersion(USER, KEY, second);
    release();
    expect(await stale).toBeNull();
    expect(await observeEntryVersions(USER, KEY, [{ clientEntryId: first, contentVersion: 1 }]))
      .toEqual({ rolledBack: [], advanced: true });
  } finally {
    release();
    await stale.catch(() => undefined);
    read.mockRestore();
  }
});

it("loads an authenticated replacement receipt after a full reset of an account with deleted entries", async () => {
  const { knownEntryVersion } = await import("../src/entryVersions");
  const { encrypt } = await import("../src/crypto/envelope");
  const { buildAad } = await import("../src/crypto/aad");
  const id = "recreated-entry";
  await observeEntryVersions(USER, KEY, [{ clientEntryId: id, contentVersion: 7 }]);
  await forgetEntryVersion(USER, KEY, id);
  await forgetAllEntryVersions(USER);

  const get = Map.prototype.get;
  const postResetReads = new WeakMap<Promise<unknown>, number>();
  const nativeReadBudget = vi.spyOn(Map.prototype, "get").mockImplementation(function (this: Map<unknown, unknown>, key) {
    const value = get.call(this, key);
    if (key === USER && value instanceof Promise) {
      const count = (postResetReads.get(value) ?? 0) + 1;
      if (count > 3) throw new Error("a completed account reset repeatedly blocked the replacement read");
      postResetReads.set(value, count);
    }
    return value;
  });
  try {
    expect(await knownEntryVersion(USER, KEY, id)).toBeNull();

    // A restored native account store supplies a new authenticated receipt.
    const replacement = Buffer.from(JSON.stringify({ [id]: 2 }));
    const blob = encrypt(KEY, replacement, buildAad("entry-versions", USER));
    await storage.setItem(accountStorageKey.entryVersions(USER), blob.toString("base64"));
    expect(await knownEntryVersion(USER, KEY, id)).toBe(2);
    expect(await observeEntryVersions(USER, KEY, [{ clientEntryId: id, contentVersion: 1 }]))
      .toEqual({ rolledBack: [id], advanced: false });
  } finally {
    nativeReadBudget.mockRestore();
  }
});

it("a superseded deletion cannot restore an old AAD requirement after the native reset completes", async () => {
  const { isV2Bound } = await import("../src/entryVersions");
  const entry = "restored-key-generation";
  await noteV2Bound(USER, KEY, entry);
  const versions = accountStorageKey.entryVersions(USER);
  const bindings = accountStorageKey.entryV2Bound(USER);
  const read = storage.getItem.bind(storage);
  const remove = storage.removeItem.bind(storage);
  let resume!: () => void;
  let entered!: () => void;
  let captured = false;
  const held = new Promise<void>(resolve => { resume = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  vi.spyOn(storage, "getItem").mockImplementation(async slot => {
    const bytes = await read(slot);
    if (!captured && slot === versions) {
      captured = true;
      entered();
      await held;
    }
    return bytes;
  });
  const stale = forgetEntryVersion(USER, KEY, entry);
  try {
    await Promise.race([waiting, stale]);
    expect(captured).toBe(true);
    // The native erase acknowledges before this one slot is physically
    // available for cleanup, a tolerated partial removal on installed stores.
    vi.spyOn(storage, "removeItem").mockImplementation(async slot => {
      if (slot === bindings) throw new Error("native deletion temporarily unavailable");
      return remove(slot);
    });
    await forgetAllEntryVersions(USER);
    expect(await read(bindings)).not.toBeNull();
    resume();
    await stale;
    await remove(bindings);
    expect(await isV2Bound(USER, KEY, entry)).toBe(false);
  } finally {
    resume();
    await stale.catch(() => {});
  }
});

it("stops opening encrypted binding records once the deleting account has retired", async () => {
  const { isV2Bound } = await import("../src/entryVersions");
  const entry = "old-private-entry";
  await noteV2Bound(USER, KEY, entry);
  const versions = accountStorageKey.entryVersions(USER);
  const bindings = accountStorageKey.entryV2Bound(USER);
  const read = storage.getItem.bind(storage);
  let entered!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  let first = true, retired = false, bindingReads = 0;
  vi.spyOn(storage, "getItem").mockImplementation(async slot => {
    const bytes = await read(slot);
    if (first && slot === versions) {
      first = false;
      entered();
      await held;
    } else if (retired && slot === bindings) bindingReads++;
    return bytes;
  });
  const deletion = forgetEntryVersion(USER, KEY, entry).then(() => true, () => false);
  try {
    await Promise.race([waiting, deletion]);
    expect(first).toBe(false);
    changeLocalSessionOwner("c".repeat(32));
    retired = true;
    release();
    expect(await deletion).toBe(false);
    expect(bindingReads).toBe(0);
    changeLocalSessionOwner(USER);
    expect(await isV2Bound(USER, KEY, entry)).toBe(true);
    expect(bindingReads).toBe(1);
  } finally {
    release();
    await deletion;
  }
});
