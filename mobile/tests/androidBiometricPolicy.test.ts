import { afterEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ has: vi.fn(), clear: vi.fn(), enable: vi.fn(), open: vi.fn() }));
vi.mock("react-native", async importOriginal => ({
  ...await importOriginal<object>(), Platform: { OS: "android" }, NativeModules: { JournalBiometrics: native },
}));
vi.mock("react-native-keychain", async importOriginal => ({
  ...await importOriginal<object>(),
  getAllGenericPasswordServices: vi.fn(async () => ["com.mindpattern.biometric-unlock.v1",
    "com.mindpattern.biometric-unlock.v1.fixture", "com.mindpattern.biometric-unlock.v10.fixture", "com.mindpattern.session-device-key.v1"]),
}));
import * as Keychain from "react-native-keychain";
import { NativeModules } from "react-native";
import storage from "./helpers/storageMock";
import { hasBiometricUnlock, unwrapBiometricDataKey, enableBiometricUnlock, disableBiometricUnlock, eraseBiometricUnlock, eraseOriginBiometricUnlocks, initializeBiometricInstallation } from "../src/biometricUnlock";
import { __resetLocalKeyLifecycleForTests } from "../src/localWriteGuard";

afterEach(() => vi.restoreAllMocks());
it("retires historic Android wraps without opening them and uses only the per-operation native credential", async () => {
  __resetLocalKeyLifecycleForTests();
  const legacy = vi.spyOn(Keychain, "getGenericPassword");
  const erase = vi.spyOn(Keychain, "resetGenericPassword");
  const key = Buffer.alloc(32, 7), owner = "a".repeat(32);
  native.has.mockResolvedValue(false);
  expect(await hasBiometricUnlock(owner)).toBe(false);
  expect(erase.mock.calls.map(([call]) => call?.service)).toEqual(["com.mindpattern.biometric-unlock.v1", "com.mindpattern.biometric-unlock.v1.fixture"]);
  native.open.mockResolvedValue(null);
  expect(await unwrapBiometricDataKey(owner)).toBeNull();
  await enableBiometricUnlock(owner, key);
  expect(native.enable).toHaveBeenCalledWith(owner, key.toString("base64"));
  native.open.mockResolvedValue(key.toString("base64"));
  expect(await unwrapBiometricDataKey(owner)).toEqual(key);
  await disableBiometricUnlock(owner);
  expect(native.clear).toHaveBeenCalledWith(owner);
  expect(legacy).not.toHaveBeenCalled();
});

it("refuses native enrollment and leaves password unlock available if the Android bridge is absent", async () => {
  __resetLocalKeyLifecycleForTests();
  const owner = "a".repeat(32);
  delete NativeModules.JournalBiometrics;
  try {
    await expect(hasBiometricUnlock(owner)).resolves.toBe(false);
    await expect(unwrapBiometricDataKey(owner)).resolves.toBeNull();
    await expect(enableBiometricUnlock(owner, Buffer.alloc(32, 7)))
      .rejects.toThrow("Native biometric custody is unavailable");
  } finally {
    NativeModules.JournalBiometrics = native;
  }
});

it("reports a cancelled Android prompt as no available biometric key", async () => {
  const metadata = vi.spyOn(storage, "getItem");
  native.open.mockRejectedValueOnce(new Error("Android prompt cancelled"));
  await expect(unwrapBiometricDataKey("a".repeat(32))).resolves.toBeNull();
  expect(metadata).not.toHaveBeenCalled();
});

it("reports native Android metadata failure as unavailable biometrics", async () => {
  native.has.mockRejectedValueOnce(new Error("Android biometric metadata failed"));

  expect(await hasBiometricUnlock("a".repeat(32))).toBe(false);
});

it("keeps an older Android wrap unavailable after enrollment and retirement both fail", async () => {
  __resetLocalKeyLifecycleForTests();
  const owner = "c".repeat(32);
  const service = `com.mindpattern.biometric-unlock.v1.${owner}`;
  const key = Buffer.alloc(32, 7);
  await Keychain.setGenericPassword(owner, key.toString("base64"), { service });
  vi.spyOn(Keychain, "resetGenericPassword").mockRejectedValueOnce(new Error("Native credential retirement unavailable"));
  vi.spyOn(Keychain, "getAllGenericPasswordServices").mockRejectedValueOnce(new Error("Native credential inventory unavailable"));

  try {
    await expect(enableBiometricUnlock(owner, key)).rejects.toThrow("Native credential retirement unavailable");

    expect(await Keychain.hasGenericPassword({ service })).toBe(true);
    expect(await hasBiometricUnlock(owner)).toBe(false);
  } finally {
    await Keychain.resetGenericPassword({ service });
  }
});

it("retires the older Android biometric services during enrollment and preserves other native credentials", async () => {
  __resetLocalKeyLifecycleForTests();
  const owner = "b".repeat(32);
  const shared = "com.mindpattern.biometric-unlock.v1";
  const olderOwner = `${shared}.${owner}`;
  const key = Buffer.alloc(32, 9), receipt = key.toString("base64");
  const options = [undefined, { service: shared }, { service: olderOwner }];
  for (const storageOptions of options) await Keychain.setGenericPassword(owner, receipt, storageOptions);

  try {
    await enableBiometricUnlock(owner, key);

    expect(await Keychain.hasGenericPassword({ service: olderOwner })).toBe(false);
    expect(await Keychain.hasGenericPassword({ service: shared })).toBe(false);
    expect(await Keychain.hasGenericPassword()).toBe(true);
  } finally {
    for (const storageOptions of options) await Keychain.resetGenericPassword(storageOptions);
  }
});

it.each(["before", "after", "short", "empty"] as const)("refuses a malformed Android native credential receipt (%s)", async damage => {
  const encoded = Buffer.alloc(32, 4).toString("base64");
  const receipt = { before: `!${encoded}`, after: `${encoded}!`, short: "abc", empty: "" }[damage];
  native.open.mockResolvedValueOnce(receipt);
  await expect(unwrapBiometricDataKey("a".repeat(32))).resolves.toBeNull();
});

it("skips the iOS reinstall inventory when Android initializes its biometric capability", async () => {
  const keys = vi.spyOn(storage, "getAllKeys").mockRejectedValueOnce(new Error("Native preference inventory unavailable"));
  try {
    await expect(initializeBiometricInstallation()).resolves.toBeUndefined();
  } finally {
    keys.mockRestore();
  }
});

it.each(["account", "origin"] as const)("clears the current native Android wrap when its %s retires", async retirement => {
  __resetLocalKeyLifecycleForTests();
  const owner = "a".repeat(32);
  const wrapped = new Map([[owner, Buffer.alloc(32, 3).toString("base64")]]);
  native.clear.mockImplementationOnce(async userId => { wrapped.delete(userId); });
  native.has.mockImplementationOnce(async userId => wrapped.has(userId));

  if (retirement === "account") await eraseBiometricUnlock(owner);
  else await eraseOriginBiometricUnlocks([owner]);
  await expect(hasBiometricUnlock(owner)).resolves.toBe(false);
  expect(wrapped.has(owner)).toBe(false);
});
