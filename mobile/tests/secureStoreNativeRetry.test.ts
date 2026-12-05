import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Keychain from "react-native-keychain";
import storage from "./helpers/storageMock";
import { runTestControl } from "./helpers/testControl";
import { retireLegacyDeviceKey, secureStore, setSecureStoreBackend } from "../src/secureStore";

const custody = Keychain as unknown as {
  __reset(): void;
  __failWrites(value: boolean): void;
};
beforeEach(() => {
  storage.__reset();
  custody.__reset();
  runTestControl(setSecureStoreBackend, null);
});
afterEach(() => {
  vi.restoreAllMocks();
  custody.__failWrites(false);
  runTestControl(setSecureStoreBackend, null);
});

it("preserves a legacy key when native custody acknowledges it without storing it", async () => {
  const service = "com.mindpattern.session-device-key.v1";
  const slot = "@mindpattern/device_k";
  const legacy = Buffer.alloc(32, 9).toString("base64");
  await storage.setItem(slot, legacy);
  vi.spyOn(Keychain, "setGenericPassword").mockResolvedValueOnce({ service });

  await expect(secureStore.setItem("pending-custody", "retained value"))
    .rejects.toThrow("device key migration did not persist");
  expect(await storage.getItem(slot)).toBe(legacy);
  expect(await storage.getItem("pending-custody")).toBeNull();

  await secureStore.setItem("pending-custody", "retained value");
  expect(await Keychain.getGenericPassword({ service })).toMatchObject({ password: legacy });
  expect(await storage.getItem(slot)).toBeNull();
  runTestControl(setSecureStoreBackend, null);
  expect(await secureStore.getItem("pending-custody")).toBe("retained value");
});

it("retries default native custody after a rejected first write without resetting the exported store", async () => {
  custody.__failWrites(true);
  try {
    const first = await secureStore.setItem("native-custody-retry", "first value")
      .then(() => "fulfilled", () => "rejected");
    expect(first).toBe("rejected");
    expect(await storage.getItem("native-custody-retry")).toBeNull();
  } finally {
    custody.__failWrites(false);
  }
  await secureStore.setItem("native-custody-retry", "recovered value");
  expect(await secureStore.getItem("native-custody-retry")).toBe("recovered value");
  const persisted = await storage.getItem("native-custody-retry");
  expect(persisted).toMatch(/^\{"v":1,"c":"/);
  expect(persisted).not.toContain("recovered value");
});

it("retires an install's legacy key on startup even when there is no signed-in session", async () => {
  const service = "com.mindpattern.session-device-key.v1";
  const oldSlot = "@mindpattern/device_k";
  const legacy = Buffer.alloc(32, 18).toString("base64");
  await storage.setItem(oldSlot, legacy);

  await retireLegacyDeviceKey();

  expect(await storage.getItem(oldSlot)).toBeNull();
  expect(await Keychain.getGenericPassword({ service })).toMatchObject({ password: legacy });
});

it("leaves a fresh install without a device key until there is something to encrypt", async () => {
  const service = "com.mindpattern.session-device-key.v1";
  await retireLegacyDeviceKey();
  expect(await Keychain.getGenericPassword({ service })).toBe(false);

  await secureStore.setItem("first-local-preference", "a real value");
  expect(await Keychain.getGenericPassword({ service })).toMatchObject({ password: expect.any(String) });
  expect(await secureStore.getItem("first-local-preference")).toBe("a real value");
});

it("keeps an existing protected key when the obsolete legacy key slot is left over", async () => {
  const service = "com.mindpattern.session-device-key.v1";
  const oldSlot = "@mindpattern/device_k";
  await secureStore.setItem("local-preference", "already protected");
  const original = await Keychain.getGenericPassword({ service });
  await storage.setItem(oldSlot, Buffer.alloc(32, 5).toString("base64"));
  runTestControl(setSecureStoreBackend, null);

  await retireLegacyDeviceKey();

  expect(await storage.getItem(oldSlot)).toBeNull();
  expect(await Keychain.getGenericPassword({ service })).toEqual(original);
  expect(await secureStore.getItem("local-preference")).toBe("already protected");
});

it("replaces an incomplete custodied key with the valid legacy key before erasing it", async () => {
  const service = "com.mindpattern.session-device-key.v1";
  const oldSlot = "@mindpattern/device_k";
  const legacy = Buffer.alloc(32, 10).toString("base64");
  await storage.setItem(oldSlot, legacy);
  await Keychain.setGenericPassword("mindpattern-device-key", Buffer.alloc(31).toString("base64"), { service });

  await retireLegacyDeviceKey();

  expect(await Keychain.getGenericPassword({ service })).toMatchObject({ password: legacy });
  expect(await storage.getItem(oldSlot)).toBeNull();
});
