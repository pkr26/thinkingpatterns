import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCipheriv } from "node:crypto";
import * as Keychain from "react-native-keychain";
import * as native from "./helpers/keychainMock";
import storage from "./helpers/storageMock";
import { runTestControl } from "./helpers/testControl";
import { secureStore, setSecureStoreBackend } from "../src/secureStore";
const key = Buffer.alloc(32, 21);
beforeEach(() => { vi.restoreAllMocks(); native.__reset(); storage.__reset(); runTestControl(setSecureStoreBackend, null); });
afterEach(() => vi.restoreAllMocks());

it.each(["versioned", "legacy"])("opens an installed %s credential using the actual native keychain identity", async format => {
  const value = "installed original bearer", nonce = Buffer.alloc(12, 4), cipher = createCipheriv("aes-256-gcm", key, nonce);
  const blob = Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()]).toString("base64");
  await Keychain.setGenericPassword("mindpattern-device-key", key.toString("base64"), { service: "com.mindpattern.session-device-key.v1" });
  await storage.setItem("@mindpattern/token", format === "versioned" ? JSON.stringify({ v: 1, c: blob }) : blob);
  expect(await secureStore.getItem("@mindpattern/token")).toBe(value);
  runTestControl(setSecureStoreBackend, null); expect(await secureStore.getItem("@mindpattern/token")).toBe(value);
});

it("does not adopt another native credential label as the session device key", async () => {
  const nonce = Buffer.alloc(12, 4), cipher = createCipheriv("aes-256-gcm", key, nonce), value = "foreign native identity bearer";
  const blob = Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()]).toString("base64");
  await Keychain.setGenericPassword("other-keychain-owner", key.toString("base64"), { service: "com.mindpattern.session-device-key.v1" });
  await storage.setItem("@mindpattern/token", JSON.stringify({ v: 1, c: blob }));
  expect(await secureStore.getItem("@mindpattern/token")).toBeNull();
});

it("keeps an installed native key authoritative when a stale legacy file key also remains", async () => {
  const nonce = Buffer.alloc(12, 4), cipher = createCipheriv("aes-256-gcm", key, nonce), value = "installed authoritative native bearer";
  const blob = Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()]).toString("base64");
  await Keychain.setGenericPassword("mindpattern-device-key", key.toString("base64"), { service: "com.mindpattern.session-device-key.v1" });
  await storage.setItem("@mindpattern/device_k", Buffer.alloc(32, 9).toString("base64")); await storage.setItem("@mindpattern/token", JSON.stringify({ v: 1, c: blob }));
  expect(await secureStore.getItem("@mindpattern/token")).toBe(value);
  expect(await storage.getItem("@mindpattern/device_k")).toBeNull();
});

it("rejects a future envelope version and non-string ciphertext even when its embedded bytes authenticate", async () => {
  const nonce = Buffer.alloc(12, 4), cipher = createCipheriv("aes-256-gcm", key, nonce), value = "strict envelope bearer";
  const blob = Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()]);
  await Keychain.setGenericPassword("mindpattern-device-key", key.toString("base64"), { service: "com.mindpattern.session-device-key.v1" });
  for (const record of [{ v: 2, c: blob.toString("base64") }, { v: 1, c: [...blob] }, { v: 1, c: blob.toJSON() }]) {
    await storage.setItem("@mindpattern/token", JSON.stringify(record)); expect(await secureStore.getItem("@mindpattern/token")).toBeNull();
  }
  await storage.setItem("@mindpattern/token", "{malformed envelope"); expect(await secureStore.getItem("@mindpattern/token")).toBeNull();
});

it("treats an unreadable native slot as absent in recovery reads and refuses it in strict reads", async () => {
  const slot = "@mindpattern/pinned_origin";
  for (const raw of ["", JSON.stringify({ v: 2, c: "sealed" }), JSON.stringify({ v: 1, c: 5 })]) {
    await storage.setItem(slot, raw);
    await expect(secureStore.getItem(slot)).resolves.toBeNull();
    await expect(secureStore.getItemStrict(slot)).rejects.toThrow(raw === "" ? "empty secure storage value" : "invalid secure storage envelope");
    expect(await storage.getItem(slot)).toBe(raw);
  }
});

it("recovers a malformed historical file key without an unnecessary native key publication", async () => {
  await storage.setItem("@mindpattern/device_k", Buffer.alloc(31, 9).toString("base64"));
  const write = Keychain.setGenericPassword; let accepted = false;
  vi.spyOn(Keychain, "setGenericPassword").mockImplementation(async (...args) => {
    if (accepted) throw new Error("Native service became unavailable after the first durable write");
    const result = await write(...args); accepted = true; return result;
  });
  await expect(secureStore.setItem("@mindpattern/token", "recovered bearer")).resolves.toBeUndefined();
  runTestControl(setSecureStoreBackend, null); expect(await secureStore.getItem("@mindpattern/token")).toBe("recovered bearer");
});
it("creates a usable credential when no historical key exists and its absent-slot deletion is unavailable", async () => {
  const remove = storage.removeItem;
  vi.spyOn(storage, "removeItem").mockImplementation(async slot => {
    if (slot === "@mindpattern/device_k") throw new Error("Native deletion service unavailable");
    return remove(slot);
  });
  await expect(secureStore.setItem("@mindpattern/token", "fresh installed bearer")).resolves.toBeUndefined();
  expect(await secureStore.getItem("@mindpattern/token")).toBe("fresh installed bearer");
});
it("rejects a malformed leading-brace record without waiting for native key custody", async () => {
  await storage.setItem("@mindpattern/token", "{invalid credential envelope");
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; }), read = Keychain.getGenericPassword;
  vi.spyOn(Keychain, "getGenericPassword").mockImplementation(async (...args) => { await held; return read(...args); });
  const reading = secureStore.getItem("@mindpattern/token");
  try {
    expect(await Promise.race([reading, new Promise<string>(resolve => setTimeout(() => resolve("blocked on native key"), 100))])).toBeNull();
  } finally { release(); await reading; }
});

it("a late legacy read cannot overwrite a newer secure-store value", async () => {
  const slot = "legacy-replacement-race";
  const nonce = Buffer.alloc(12, 4), cipher = createCipheriv("aes-256-gcm", key, nonce);
  const legacy = Buffer.concat([nonce, cipher.update("old-secret"), cipher.final(), cipher.getAuthTag()]).toString("base64");
  await Keychain.setGenericPassword("mindpattern-device-key", key.toString("base64"), { service: "com.mindpattern.session-device-key.v1" });
  await storage.setItem(slot, legacy);
  const read = storage.getItem.bind(storage);
  let release!: () => void, entered!: () => void, first = true;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  vi.spyOn(storage, "getItem").mockImplementation(async name => {
    const value = await read(name);
    if (name === slot && first) { first = false; entered(); await gate; }
    return value;
  });
  const oldRead = secureStore.getItem(slot);
  try {
    await waiting;
    await secureStore.setItem(slot, "new-secret");
    release();
    expect(await oldRead).toBe("old-secret");
    expect(await secureStore.getItem(slot)).toBe("new-secret");
  } finally { release(); await oldRead.catch(() => {}); }
});

it("strict reads reject structurally invalid envelopes even when their ciphertext is authentic", async () => {
  const nonce = Buffer.alloc(12, 4);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const blob = Buffer.concat([nonce, cipher.update("strict envelope bearer"), cipher.final(), cipher.getAuthTag()]);
  await Keychain.setGenericPassword("mindpattern-device-key", key.toString("base64"), { service: "com.mindpattern.session-device-key.v1" });
  for (const record of [{ v: 2, c: blob.toString("base64") }, { v: 1, c: [...blob] }, { v: 1, c: blob.toJSON() }]) {
    await storage.setItem("@mindpattern/token", JSON.stringify(record));
    await expect(secureStore.getItemStrict("@mindpattern/token")).rejects.toThrow();
    expect(await secureStore.getItem("@mindpattern/token")).toBeNull();
  }
});

it("strict empty records reject without waiting for unavailable native key custody", async () => {
  await storage.setItem("@mindpattern/token", "");
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const read = Keychain.getGenericPassword;
  vi.spyOn(Keychain, "getGenericPassword").mockImplementation(async (...args) => { await held; return read(...args); });
  const reading = secureStore.getItemStrict("@mindpattern/token").then(() => "resolved", () => "rejected");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([reading, new Promise<string>(resolve => { timer = setTimeout(() => resolve("still pending"), 250); })]);
    expect(outcome).toBe("rejected");
  } finally {
    if (timer) clearTimeout(timer);
    release();
    await reading;
  }
});
