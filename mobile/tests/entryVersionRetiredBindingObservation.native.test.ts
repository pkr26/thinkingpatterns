import crypto from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import storage from "./helpers/storageMock";
import { engine } from "./helpers/nodeEngine";
import { runTestControl } from "./helpers/testControl";
import {
  __resetLocalKeyLifecycleForTests,
  changeLocalSessionOwner,
  installLocalDataKey,
  waitLocalWriteCommits,
} from "../src/localWriteGuard";
import {
  forgetAllEntryVersions,
  isV2Bound,
  noteV2Bound,
  observeEntryVersions,
  rebindEntryVersions,
  resetEntryVersionMirrors,
} from "../src/entryVersions";

let key: Buffer;

// Genuine independent native ciphertext for a post-delete storage publication.
// This is valid binding JSON, using the account wire's nonce12/tag16 and AAD.
function nativeBinding(ids: string[], user: string): string {
  const plaintext = Buffer.from(JSON.stringify(ids), "utf8");
  try {
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(Buffer.from(JSON.stringify(["entry-v2-bound", user])));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString("base64");
  } finally { plaintext.fill(0); }
}

function holdNativeOperation() {
  let admitted!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { admitted = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { entered, release, hold: async () => { admitted(); await wait; } };
}

beforeEach(() => {
  vi.restoreAllMocks();
  storage.__reset();
  runTestControl(__resetLocalKeyLifecycleForTests);
  runTestControl(resetEntryVersionMirrors);
  key = Buffer.alloc(32, 53);
});

afterEach(async () => {
  await waitLocalWriteCommits();
  vi.restoreAllMocks();
  runTestControl(resetEntryVersionMirrors);
  runTestControl(__resetLocalKeyLifecycleForTests);
  key.fill(0);
});

it("a reset-retired rebind does not remember a later binding whose storage disappears", async () => {
  const user = crypto.randomBytes(16).toString("hex");
  changeLocalSessionOwner(user);
  installLocalDataKey(user, key);
  const previous = "pre-reset-bound-entry", replacement = "post-delete-published-binding";
  const versionsSlot = "mindpattern.entryVersions." + user;
  const bindingSlot = "mindpattern.entryV2Bound." + user;
  const replacementRecord = nativeBinding([replacement], user);
  expect(await observeEntryVersions(user, key, [{ clientEntryId: previous, contentVersion: 8 }]))
    .toEqual({ rolledBack: [], advanced: true });
  await noteV2Bound(user, key, previous);
  expect(await isV2Bound(user, key, previous)).toBe(true);

  const nativeWrite = storage.setItem.bind(storage);
  const nativeRemove = storage.removeItem.bind(storage);
  let releaseWrite!: () => void, writeAdmitted!: () => void;
  let releaseEraseAck!: () => void, physicallyDeleted!: () => void;
  const writeGate = new Promise<void>(resolve => { releaseWrite = resolve; });
  const admittedWrite = new Promise<void>(resolve => { writeAdmitted = resolve; });
  const eraseAckGate = new Promise<void>(resolve => { releaseEraseAck = resolve; });
  const bindingDeleted = new Promise<void>(resolve => { physicallyDeleted = resolve; });
  let heldWrite = false, heldEraseAck = false;
  const write = vi.spyOn(storage, "setItem").mockImplementation(async (name, value) => {
    if (name === versionsSlot && !heldWrite) {
      heldWrite = true;
      writeAdmitted();
      await writeGate;
    }
    await nativeWrite(name, value);
  });
  const remove = vi.spyOn(storage, "removeItem").mockImplementation(async name => {
    await nativeRemove(name);
    if (name === bindingSlot && !heldEraseAck) {
      heldEraseAck = true;
      // The real native Map deletion is already complete. Only its acknowledgement
      // is delayed, in both ordinary source and the candidate mutation.
      physicallyDeleted();
      await eraseAckGate;
    }
  });
  let rebinding: Promise<void> | undefined, erasing: Promise<void> | undefined;
  let restoreCipher: (() => void) | undefined;
  try {
    rebinding = rebindEntryVersions(user, key, key);
    void rebinding.catch(() => {});
    await Promise.race([admittedWrite, rebinding.then(() => { throw new Error("Native version write was never admitted"); })]);
    erasing = forgetAllEntryVersions(user);
    const unavailableCipher = vi.spyOn(engine, "createCipheriv").mockImplementation(() => {
      throw new Error("Native cipher is unavailable after reset");
    });
    restoreCipher = () => { unavailableCipher.mockRestore(); };
    releaseWrite();
    await Promise.race([bindingDeleted, erasing.then(() => { throw new Error("Native binding erasure was never admitted"); })]);

    // A fresh authenticated storage record is published after the physical
    // deletion, before its acknowledgement. It is never observed through an
    // entry API here. Both providers retain their real native Map behavior.
    await storage.setItem(bindingSlot, replacementRecord);
    releaseEraseAck();
    await Promise.all([erasing, rebinding]);
    restoreCipher();
    await waitLocalWriteCommits(user);

    // The module promises process observations survive disappearing storage.
    // A retired old rebind must not have observed this replacement-generation ID.
    await storage.removeItem(bindingSlot);
    expect(await storage.getItem(bindingSlot)).toBeNull();
    expect(await isV2Bound(user, key, replacement)).toBe(false);
  } finally {
    releaseWrite();
    releaseEraseAck();
    await Promise.allSettled([rebinding, erasing]);
    await waitLocalWriteCommits(user);
    restoreCipher?.();
    write.mockRestore();
    remove.mockRestore();
  }
});

it("keeps a rebind waiting behind an earlier reset from reading the replacement generation's bindings", async () => {
  const user = crypto.randomBytes(16).toString("hex"), entry = "new-reset-binding";
  changeLocalSessionOwner(user);
  installLocalDataKey(user, key);
  const versionsSlot = `mindpattern.entryVersions.${user}`;
  const bindingSlot = `mindpattern.entryV2Bound.${user}`;
  const firstRemoval = holdNativeOperation(), nextAcknowledgement = holdNativeOperation();
  const nativeRemove = storage.removeItem;
  let versionRemovals = 0;
  vi.spyOn(storage, "removeItem").mockImplementation(async slot => {
    if (slot === versionsSlot && ++versionRemovals === 1) await firstRemoval.hold();
    await nativeRemove(slot);
    if (slot === bindingSlot && versionRemovals === 2) await nextAcknowledgement.hold();
  });

  const first = forgetAllEntryVersions(user);
  let replacing: Promise<void> | undefined, rebinding: Promise<void> | undefined;
  try {
    await Promise.race([firstRemoval.entered, first.then(() => { throw new Error("First native reset was never admitted"); })]);
    rebinding = rebindEntryVersions(user, key, key);
    const completion = replacing = forgetAllEntryVersions(user);
    firstRemoval.release();
    await Promise.race([nextAcknowledgement.entered, completion.then(() => { throw new Error("Next native reset was never admitted"); })]);
    await storage.setItem(bindingSlot, nativeBinding([entry], user));
    nextAcknowledgement.release();
    await Promise.all([completion, rebinding]);

    await nativeRemove(bindingSlot);
    expect(await isV2Bound(user, key, entry)).toBe(false);
  } finally {
    firstRemoval.release();
    nextAcknowledgement.release();
    await Promise.allSettled([first, replacing, rebinding]);
  }
});

it("revalidates the session before sealing checkpoints after the native binding read", async () => {
  const user = crypto.randomBytes(16).toString("hex");
  changeLocalSessionOwner(user);
  installLocalDataKey(user, key);
  await observeEntryVersions(user, key, [{ clientEntryId: "pre-retired-key", contentVersion: 8 }]);
  const bindingSlot = `mindpattern.entryV2Bound.${user}`;
  const bindingRead = holdNativeOperation();
  const read = storage.getItem;
  vi.spyOn(storage, "getItem").mockImplementation(async slot => {
    const result = await read(slot);
    if (slot === bindingSlot) await bindingRead.hold();
    return result;
  });
  const rebind = rebindEntryVersions(user, key, key);
  try {
    await Promise.race([bindingRead.entered, rebind.then(() => { throw new Error("Native binding read was never admitted"); })]);
    changeLocalSessionOwner(null);
    const unavailableCipher = vi.spyOn(engine, "createCipheriv").mockImplementation(() => {
      throw new Error("Native cipher unavailable after session retirement");
    });
    bindingRead.release();
    try {
      await expect(rebind).rejects.toThrow("The local account/session changed");
    } finally {
      unavailableCipher.mockRestore();
    }
  } finally {
    bindingRead.release();
    await Promise.allSettled([rebind]);
  }
});
