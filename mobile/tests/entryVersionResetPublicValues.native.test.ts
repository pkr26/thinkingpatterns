import crypto from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import storage from "./helpers/storageMock";
import { runTestControl } from "./helpers/testControl";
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
  resetEntryVersionMirrors,
} from "../src/entryVersions";

const KEY = Buffer.alloc(32, 23);

// A fresh native identifier keeps every invocation independent of previous
// completed resets, including a runner that reuses its module instance.
function openOwner(): string {
  const user = crypto.randomBytes(16).toString("hex");
  changeLocalSessionOwner(user);
  installLocalDataKey(user, KEY);
  return user;
}

// Independent decoder for the persisted nonce12/ciphertext/tag16 wire format.
// The expected JSON and AAD contexts below are literal account-store contracts.
function nativeJson(raw: string, context: string, user: string): unknown {
  const bytes = Buffer.from(raw, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", KEY, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(JSON.stringify([context, user])));
  decipher.setAuthTag(bytes.subarray(-16));
  const plain = Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]);
  try { return JSON.parse(plain.toString("utf8")); }
  finally { plain.fill(0); }
}

beforeEach(() => {
  vi.restoreAllMocks();
  storage.__reset();
  runTestControl(__resetLocalKeyLifecycleForTests);
  runTestControl(resetEntryVersionMirrors);
});

afterEach(async () => {
  await waitLocalWriteCommits();
  vi.restoreAllMocks();
  runTestControl(resetEntryVersionMirrors);
});

it("a completed entry reset permits a new observation and remembers its version", async () => {
  const user = openOwner(), entry = "fresh-after-completed-reset";
  expect(await observeEntryVersions(user, KEY, [{ clientEntryId: entry, contentVersion: 5 }]))
    .toEqual({ rolledBack: [], advanced: true });
  expect(await knownEntryVersion(user, KEY, entry)).toBe(5);

  await forgetAllEntryVersions(user);

  expect(await observeEntryVersions(user, KEY, [{ clientEntryId: entry, contentVersion: 9 }]))
    .toEqual({ rolledBack: [], advanced: true });
  expect(await knownEntryVersion(user, KEY, entry)).toBe(9);
  const raw = await storage.getItem("mindpattern.entryVersions." + user);
  expect(raw).not.toBeNull();
  expect(nativeJson(raw!, "entry-versions", user)).toEqual({ [entry]: 9 });
});

it("lookups begun during an admitted erasure reflect the completed reset", async () => {
  const user = openOwner(), entry = "erased-version-and-binding";
  const versionsSlot = "mindpattern.entryVersions." + user;
  const bindingSlot = "mindpattern.entryV2Bound." + user;
  expect(await observeEntryVersions(user, KEY, [{ clientEntryId: entry, contentVersion: 8 }]))
    .toEqual({ rolledBack: [], advanced: true });
  await noteV2Bound(user, KEY, entry);
  expect(await knownEntryVersion(user, KEY, entry)).toBe(8);
  expect(await isV2Bound(user, KEY, entry)).toBe(true);
  expect(nativeJson((await storage.getItem(versionsSlot))!, "entry-versions", user)).toEqual({ [entry]: 8 });
  expect(nativeJson((await storage.getItem(bindingSlot))!, "entry-v2-bound", user)).toEqual([entry]);

  const nativeRemove = storage.removeItem.bind(storage);
  let release!: () => void, acquired!: () => void, held = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const admitted = new Promise<void>(resolve => { acquired = resolve; });
  const remove = vi.spyOn(storage, "removeItem").mockImplementation(async name => {
    if (name === versionsSlot && !held) { held = true; acquired(); await gate; }
    await nativeRemove(name);
  });
  let erasing: Promise<void> | undefined;
  let known: Promise<number | null> | undefined, bound: Promise<boolean> | undefined;
  try {
    erasing = forgetAllEntryVersions(user);
    // Admit the held native deletion before reading from the checkpoint slots.
    await Promise.race([admitted, erasing.then(() => { throw new Error("Native erasure was never admitted"); })]);
    known = knownEntryVersion(user, KEY, entry);
    bound = isV2Bound(user, KEY, entry);
    // getItem snapshots its native Map value at invocation. Release in this
    // same stack, without a timer, turn-count probe or completion-flag assertion.
    release();
    const [knownAfter, boundAfter] = await Promise.all([known, bound]);
    await erasing;
    await waitLocalWriteCommits(user);
    expect(knownAfter).toBeNull();
    expect(boundAfter).toBe(false);
    expect(await storage.getItem(versionsSlot)).toBeNull();
    expect(await storage.getItem(bindingSlot)).toBeNull();
  } finally {
    release();
    await Promise.allSettled([erasing, known, bound]);
    await waitLocalWriteCommits(user);
    remove.mockRestore();
  }
});

it("late native reads cannot restore version and binding marks for a deleted entry", async () => {
  const user = openOwner();
  const entry = "deleted-and-recreated-entry";
  const retained = "second-entry-retains-its-marks";
  const versionSlot = "mindpattern.entryVersions." + user;
  const bindingSlot = "mindpattern.entryV2Bound." + user;
  await observeEntryVersions(user, KEY, [
    { clientEntryId: entry, contentVersion: 8 },
    { clientEntryId: retained, contentVersion: 6 },
  ]);
  await noteV2Bound(user, KEY, entry);
  await noteV2Bound(user, KEY, retained);

  const read = storage.getItem.bind(storage);
  const heldSlots = new Map([[versionSlot, 2], [bindingSlot, 2]]);
  let release!: () => void;
  let captured!: () => void;
  const receipt = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { captured = resolve; });
  const observe = vi.spyOn(storage, "getItem").mockImplementation(async slot => {
    const value = await read(slot);
    const remaining = heldSlots.get(slot);
    if (remaining !== undefined) {
      if (remaining === 1) heldSlots.delete(slot);
      else heldSlots.set(slot, remaining - 1);
      if (heldSlots.size === 0) captured();
      await receipt;
    }
    return value;
  });
  const lateVersion = knownEntryVersion(user, KEY, entry);
  const lateBinding = isV2Bound(user, KEY, entry);
  const lateObservation = observeEntryVersions(user, KEY, [{ clientEntryId: entry, contentVersion: 9 }]);
  const lateNote = noteV2Bound(user, KEY, entry);
  const late = [lateVersion, lateBinding, lateObservation, lateNote] as const;
  try {
    await ready;
    await forgetEntryVersion(user, KEY, entry);
    release();
    expect(await Promise.all(late)).toEqual([null, false, { rolledBack: [], advanced: false }, undefined]);

    expect(await knownEntryVersion(user, KEY, entry)).toBeNull();
    expect(await isV2Bound(user, KEY, entry)).toBe(false);
    expect(await observeEntryVersions(user, KEY, [{ clientEntryId: entry, contentVersion: 1 }]))
      .toEqual({ rolledBack: [], advanced: true });
    expect(await knownEntryVersion(user, KEY, entry)).toBe(1);
    await noteV2Bound(user, KEY, entry);
    expect(await isV2Bound(user, KEY, entry)).toBe(true);
    runTestControl(resetEntryVersionMirrors);
    expect(await knownEntryVersion(user, KEY, entry)).toBe(1);
    expect(await knownEntryVersion(user, KEY, retained)).toBe(6);
    expect(await isV2Bound(user, KEY, entry)).toBe(true);
    expect(await isV2Bound(user, KEY, retained)).toBe(true);
  } finally {
    release();
    await Promise.allSettled(late);
    observe.mockRestore();
  }
});

it("recognizes completion of a reset before reading the next entry version", async () => {
  const user = openOwner();
  await observeEntryVersions(user, KEY, [{ clientEntryId: "saved", contentVersion: 3 }]);
  await forgetAllEntryVersions(user);
  const has = Map.prototype.has;
  let ownerLookups = 0;
  const observation = vi.spyOn(Map.prototype, "has").mockImplementation(function (this: Map<unknown, unknown>, key) {
    if (key === user && ++ownerLookups > 24) throw new Error("Entry version lookup repeatedly waits for a completed reset");
    return has.call(this, key);
  });
  try {
    await expect(knownEntryVersion(user, KEY, "saved")).resolves.toBeNull();
  } finally {
    observation.mockRestore();
  }
});
