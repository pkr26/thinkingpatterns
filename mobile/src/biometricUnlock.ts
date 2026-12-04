/** Protected credential reads prompt even without an accessControl option.
 * Presence checks use native metadata APIs; only an explicit unlock reads keys. */
import { NativeModules, Platform } from "react-native";
import * as Keychain from "react-native-keychain";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { captureLocalWritePermit, assertLocalWritePermit, commitLocalWrite, commitLocalErasureWrite, commitOriginErasureWrite, localWriteScopeEpoch } from "./localWriteGuard";
import { accountStorageKey, isOriginBoundStorageKey } from "./accountStorage";
const SERVICE = "com.mindpattern.biometric-unlock.v1";
const serviceFor = (userId: string): string => `${SERVICE}.${userId}`;
const legacyDisabled = accountStorageKey.biometricLegacyDisabled;
const ownerMarker = accountStorageKey.biometricOwner;
const INSTALL_POLICY = "@mindpattern/biometric.install.v1";
const authenticatedLegacyOwners = new Set<string>();
let mutations: Promise<unknown> = Promise.resolve();
function serialized<T>(run: () => Promise<T>): Promise<T> {
  const pending = mutations.then(run, run); mutations = pending.catch(() => {}); return pending;
}
interface AndroidBiometrics {
  has(owner: string): Promise<boolean>;
  clear(owner: string): Promise<void>;
  enable(owner: string, key: string): Promise<void>;
  open(owner: string): Promise<string | null>;
}
function androidCustody(): AndroidBiometrics {
  const native = NativeModules.JournalBiometrics as AndroidBiometrics | undefined;
  if (!native) throw new Error("Native biometric custody is unavailable");
  return native;
}
/** Android v1 allows time-window and device-credential authentication. Never
 * authenticate with that slot on upgrade, including the old shared service. */
export async function retireLegacyAndroidBiometrics(): Promise<void> {
  if (Platform.OS !== "android") return;
  await serialized(async () => {
    const slots = await Keychain.getAllGenericPasswordServices();
    for (const slot of slots) if (slot === SERVICE || slot.startsWith(SERVICE + "."))
      await Keychain.resetGenericPassword({ service: slot });
  });
}
async function exists(service: string): Promise<boolean> {
  try { return await Keychain.hasGenericPassword({ service }); } catch { return false; }
}
async function legacyAllowed(userId: string): Promise<boolean> {
  try { return (await AsyncStorage.getItem(legacyDisabled(userId))) !== "1"; } catch { return false; }
}
/** iOS Keychain items can survive uninstall. Record whether this sandbox already
 * held account data before sign-in can write new credentials. An existing install
 * may have enrolled with an older app that did not yet record an owner marker. */
export async function initializeBiometricInstallation(): Promise<void> {
  if (Platform.OS !== "ios") return;
  await serialized(async () => {
    if (await AsyncStorage.getItem(INSTALL_POLICY) !== null) return;
    const keys = await AsyncStorage.getAllKeys();
    const upgrading = keys.some(key => key === "@mindpattern/user_id" || isOriginBoundStorageKey(key));
    await AsyncStorage.setItem(INSTALL_POLICY, upgrading ? "upgrade" : "enrollment-required");
  });
}

async function iosBiometricService(userId: string): Promise<string | null> {
  try {
    const marker = await AsyncStorage.getItem(ownerMarker(userId));
    if (marker !== "1" && (marker !== null || await AsyncStorage.getItem(INSTALL_POLICY) !== "upgrade")) return null;
    const service = serviceFor(userId);
    if (await exists(service)) return service;
    return await legacyAllowed(userId) && await exists(SERVICE) ? SERVICE : null;
  } catch { return null; }
}
export async function biometricsSupported(): Promise<boolean> {
  try { return (await Keychain.getSupportedBiometryType()) !== null; } catch { return false; }
}
export async function enableBiometricUnlock(userId: string, dataKey: Buffer): Promise<void> {
  if (dataKey.length !== 32) throw new Error("Invalid biometric data key");
  const permit = captureLocalWritePermit(userId, dataKey), encoded = dataKey.toString("base64");
  // Keychain calls are physical key publications too. Track the entire
  // admitted mutation so deletion/rotation cannot finish before it drains.
  await commitLocalWrite(permit, () => serialized(async () => {
    assertLocalWritePermit(permit);
    // Publish the non-secret owner inventory before the native key. A crash
    // after Keychain accepts the wrap must never leave an unenumerable
    // per-owner service that a later origin retirement cannot discover.
    await AsyncStorage.setItem(ownerMarker(userId), Platform.OS === "ios" ? "pending" : "1");
    if (Platform.OS === "android") {
      await Keychain.resetGenericPassword({ service: serviceFor(userId) });
      await Keychain.resetGenericPassword({ service: SERVICE });
      await androidCustody().enable(userId, encoded);
      return;
    }
    const result = await Keychain.setGenericPassword(userId, encoded, {
      service: serviceFor(userId), accessControl: Keychain.ACCESS_CONTROL.BIOMETRY_CURRENT_SET,
      accessible: Keychain.ACCESSIBLE.WHEN_PASSCODE_SET_THIS_DEVICE_ONLY,
    });
    if (!result) throw new Error("biometric secure storage rejected the data-key wrap");
    // A prompting legacy read is the only safe way to attribute the shared
    // upgrade-era slot. If it was not authenticated as this user, leave it
    // protected and tombstone fallback for this account; it may belong to a
    // different account that still uses this installation.
    if (authenticatedLegacyOwners.has(userId)) {
      await Keychain.resetGenericPassword({ service: SERVICE });
      authenticatedLegacyOwners.delete(userId);
      await AsyncStorage.removeItem(legacyDisabled(userId));
    } else {
      await AsyncStorage.setItem(legacyDisabled(userId), "1");
    }
    await AsyncStorage.setItem(ownerMarker(userId), "1");
  }));
}
export async function disableBiometricUnlock(userId: string): Promise<void> {
  // A legacy slot cannot be attributed without authenticating. Suppress its
  // fallback for this account without reading/deleting another owner's key.
  const epoch = localWriteScopeEpoch();
  // Administrative removal is also used after the account is tombstoned
  // and while rekey freezes producers, so it does not require an active key.
  await commitLocalErasureWrite(userId, epoch, () => serialized(async () => {
    if (epoch !== localWriteScopeEpoch()) throw new Error("The biometric removal belongs to a retired session");
    await AsyncStorage.setItem(legacyDisabled(userId), "1");
    if (Platform.OS === "android") await androidCustody().clear(userId);
    await Keychain.resetGenericPassword({ service: serviceFor(userId) });
    if (authenticatedLegacyOwners.has(userId)) {
      await Keychain.resetGenericPassword({ service: SERVICE });
      authenticatedLegacyOwners.delete(userId);
    }
    await AsyncStorage.removeItem(ownerMarker(userId));
  }));
}

/** Irreversible account/origin retirement. Unlike the user-facing disable
 * operation above, this lane retires the un-attributable legacy singleton
 * as well: keeping it would leave a raw data-key wrap orphaned after the
 * owning origin is gone. It also removes the temporary compatibility
 * tombstone so no account-labelled metadata survives erasure. */
export async function eraseBiometricUnlock(userId: string): Promise<void> {
  const epoch = localWriteScopeEpoch();
  await commitLocalErasureWrite(userId, epoch, () => serialized(async () => {
    if (epoch !== localWriteScopeEpoch()) throw new Error("The biometric erasure belongs to a retired session");
    if (Platform.OS === "android") await androidCustody().clear(userId);
    await Keychain.resetGenericPassword({ service: serviceFor(userId) });
    await Keychain.resetGenericPassword({ service: SERVICE });
    authenticatedLegacyOwners.delete(userId);
    await AsyncStorage.multiRemove([legacyDisabled(userId), ownerMarker(userId)]);
  }));
}
/** Retire every biometric slot owned by the old API origin. The shared v1
 * slot has no recoverable owner label, so it must be erased even when the
 * credential tuple is already missing and the storage inventory contains
 * only username-scoped caches. */
export async function eraseOriginBiometricUnlocks(userIds: readonly string[]): Promise<void> {
  const epoch = localWriteScopeEpoch();
  const owners = [...new Set(userIds)];
  await commitOriginErasureWrite(epoch, () => serialized(async () => {
    if (epoch !== localWriteScopeEpoch()) throw new Error("The biometric erasure belongs to a retired origin");
    for (const owner of owners) {
      if (Platform.OS === "android") await androidCustody().clear(owner);
      await Keychain.resetGenericPassword({ service: serviceFor(owner) });
    }
    await Keychain.resetGenericPassword({ service: SERVICE });
    authenticatedLegacyOwners.clear();
    const markers = owners.flatMap((owner) => [legacyDisabled(owner), ownerMarker(owner)]);
    if (markers.length > 0) await AsyncStorage.multiRemove(markers);
    if (epoch !== localWriteScopeEpoch()) throw new Error("The biometric erasure belongs to a retired origin");
  }));
}
export async function hasBiometricUnlock(userId: string): Promise<boolean> {
  if (Platform.OS === "android") {
    try { await retireLegacyAndroidBiometrics(); return await androidCustody().has(userId); }
    catch { return false; }
  }
  return (await iosBiometricService(userId)) !== null;
}
export async function unwrapBiometricDataKey(userId: string): Promise<Buffer | null> {
  if (Platform.OS === "android") {
    try {
      const encoded = await androidCustody().open(userId);
      return encoded && /^[A-Za-z0-9+/]{43}=$/.test(encoded) ? Buffer.from(encoded, "base64") : null;
    } catch { return null; }
  }
  const service = await iosBiometricService(userId);
  if (!service) return null;
  try {
    const creds = await Keychain.getGenericPassword({ service, accessControl: Keychain.ACCESS_CONTROL.BIOMETRY_CURRENT_SET });
    if (!creds || creds.username !== userId || !/^[A-Za-z0-9+/]{43}=$/.test(creds.password)) return null;
    const key = Buffer.from(creds.password, "base64");
    if (key.length !== 32) { key.fill(0); return null; }
    if (service === SERVICE) authenticatedLegacyOwners.add(userId);
    return key;
  } catch { return null; }
}
