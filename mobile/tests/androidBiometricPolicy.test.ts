import { afterEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ has: vi.fn(), clear: vi.fn(), enable: vi.fn(), open: vi.fn() }));
vi.mock("react-native", async importOriginal => ({
  ...await importOriginal<object>(), Platform: { OS: "android" }, NativeModules: { JournalBiometrics: native },
}));
vi.mock("react-native-keychain", async importOriginal => ({
  ...await importOriginal<object>(),
  getAllGenericPasswordServices: vi.fn(async () => ["com.mindpattern.biometric-unlock.v1",
    "com.mindpattern.biometric-unlock.v1.fixture", "com.mindpattern.session-device-key.v1"]),
}));
import * as Keychain from "react-native-keychain";
import { hasBiometricUnlock, unwrapBiometricDataKey, enableBiometricUnlock, disableBiometricUnlock } from "../src/biometricUnlock";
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
