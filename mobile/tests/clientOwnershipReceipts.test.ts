import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { accountStorageKey } from "../src/accountStorage";
import { api, setBaseUrl } from "../src/api/client";
import { __resetLocalKeyLifecycleForTests } from "../src/localWriteGuard";
import { secureStore, setSecureStoreBackend } from "../src/secureStore";
import { defaultKdfParams } from "../src/crypto/keyEnvelope";
import * as keychain from "./helpers/keychainMock";
import storage from "./helpers/storageMock";
import { runTestControl } from "./helpers/testControl";

const USER = "d".repeat(32);
const TOKEN = "@mindpattern/token";
const PIN = "@mindpattern/pinned_origin";
const BASE = "@mindpattern/base_url";
const OLD_ORIGIN = "https://old-journal.example.test";
const NEW_ORIGIN = "https://new-journal.example.test";

function hold() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const waiting = new Promise<void>(resolve => { release = resolve; });
  return { entered, release, async wait() { enter(); await waiting; } };
}

beforeEach(() => {
  storage.__reset();
  keychain.__reset();
  runTestControl(setSecureStoreBackend, null);
  runTestControl(__resetLocalKeyLifecycleForTests);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  { route: "recovery login", signedIn: false, request: () => api.recoverLogin("alice", "test-proof", "v2") },
  { route: "password reset", signedIn: true, request: () => api.resetPasswordWithRecovery("test-proof", { new_salt: "salt", new_verifier: "verifier", wrapped_data_key: "envelope" }, "test-processing") },
  { route: "envelope upgrade", signedIn: true, request: () => api.upgradeKeyEnvelope(defaultKdfParams(), "envelope", "test-processing", "test-proof") },
])("refuses an unverifiable native $route response", async ({ signedIn, request }) => {
  if (signedIn) await api.setSession("current bearer", USER, "alice");
  const outcome = await Promise.resolve().then(request).catch((error: unknown) => error);
  expect(outcome).toMatchObject({ status: 0, message: expect.stringContaining("could not verify this request") });
});

it("reports a retired request when sign-out completes before its native bearer read", async () => {
  await api.setSession("earlier bearer", USER, "alice");
  const gate = hold();
  const read = secureStore.getItem.bind(secureStore);
  vi.spyOn(secureStore, "getItem").mockImplementation(async slot => {
    if (slot === TOKEN) await gate.wait();
    return read(slot);
  });
  const pending = api.insights().catch((error: unknown) => error);
  try {
    await gate.entered;
    await api.clearSession();
    gate.release();
    expect(await pending).toMatchObject({ status: 0, code: "stale_operation" });
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    gate.release();
    await pending;
  }
});

it("reports a retired sign-in when an earlier trust decision returns after sign-out", async () => {
  await setBaseUrl(NEW_ORIGIN);
  await secureStore.setItem(PIN, OLD_ORIGIN);
  const gate = hold();
  const read = secureStore.getItemStrict.bind(secureStore);
  vi.spyOn(secureStore, "getItemStrict").mockImplementation(async slot => {
    const value = await read(slot);
    if (slot === PIN) await gate.wait();
    return value;
  });
  const pending = api.login("alice", "fixture-verifier").catch((error: unknown) => error);
  try {
    await gate.entered;
    await api.clearSession();
    gate.release();
    expect(await pending).toMatchObject({ status: 0, code: "stale_operation" });
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    gate.release();
    await pending;
  }
});

it("reports a retired credential adoption before evaluating its earlier origin receipt", async () => {
  await setBaseUrl(NEW_ORIGIN);
  const gate = hold();
  const read = storage.getItem.bind(storage);
  vi.spyOn(storage, "getItem").mockImplementation(async slot => {
    const value = await read(slot);
    if (slot === BASE) await gate.wait();
    return value;
  });
  const pending = api.setSession("earlier bearer", USER, "alice", { issuedAtOrigin: OLD_ORIGIN }).catch((error: unknown) => error);
  let signOut: Promise<void> | undefined;
  try {
    await gate.entered;
    signOut = api.clearSession();
    gate.release();
    expect(await pending).toMatchObject({ status: 0, code: "stale_operation" });
    await signOut;
    expect(await api.isLoggedIn()).toBe(false);
  } finally {
    gate.release();
    await pending;
    await signOut;
  }
});

it("does not initialize account preferences after sign-out retires the optional trust lookup", async () => {
  const gate = hold();
  const read = secureStore.getItem.bind(secureStore);
  vi.spyOn(secureStore, "getItem").mockImplementation(async slot => {
    const value = await read(slot);
    if (slot === PIN) await gate.wait();
    return value;
  });
  const pending = api.setSession("earlier bearer", USER, "alice").catch((error: unknown) => error);
  let signOut: Promise<void> | undefined;
  try {
    await gate.entered;
    signOut = api.clearSession();
    gate.release();
    expect(await pending).toMatchObject({ status: 0, code: "stale_operation" });
    await signOut;
    expect(await secureStore.getItem(accountStorageKey.uiState(USER))).toBeNull();
  } finally {
    gate.release();
    await pending;
    await signOut;
  }
});

it("skips another native bearer read when sign-out retires requests awaiting the same credential publication", async () => {
  const gate = hold();
  const write = secureStore.setItem.bind(secureStore);
  vi.spyOn(secureStore, "setItem").mockImplementation(async (slot, value) => {
    await write(slot, value);
    if (slot === TOKEN) await gate.wait();
  });
  const publishing = api.setSession("current bearer", USER, "alice");
  await gate.entered;
  const readToken = secureStore.getItem.bind(secureStore);
  let tokenReads = 0;
  let signOut: Promise<void> | undefined;
  vi.spyOn(secureStore, "getItem").mockImplementation(slot => {
    if (slot === TOKEN && ++tokenReads === 1) signOut = api.clearSession();
    return readToken(slot);
  });
  const firstRequest = api.insights().catch((error: unknown) => error);
  const secondRequest = api.insights().catch((error: unknown) => error);
  try {
    // Both requests enter the publication wait while the native token write is held.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(tokenReads).toBe(0);
    gate.release();
    await publishing;
    for (const result of await Promise.all([firstRequest, secondRequest])) {
      expect(result).toMatchObject({ status: 0, code: "stale_operation" });
    }
    await signOut;
    expect(tokenReads).toBe(1);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    gate.release();
    await Promise.allSettled([publishing, firstRequest, secondRequest, signOut]);
  }
});
