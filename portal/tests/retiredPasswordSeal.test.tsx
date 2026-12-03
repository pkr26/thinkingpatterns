import { act } from "react";
import { expect, it, vi } from "vitest";
import { api, auth } from "../src/api";
import * as keyCrypto from "../src/crypto";
import { PatientsView } from "../src/views/PatientsView";
import { flush, press, render, typeInto } from "./helpers/rtr";

it("wipes the completed private-key reseal when the clinician leaves before password commit", async () => {
  const username = "retiring-clinician";
  const currentPassword = "Current!synthetic1";
  const salt = new Uint8Array(16).fill(23);
  const master = await keyCrypto.deriveMasterKey(currentPassword, salt);
  const keys = await keyCrypto.derivePortalKeys(master);
  const identity = await keyCrypto.generateTherapistKeyPair(keys.wrapKek, username);
  const session = {
    username, userId: "a".repeat(32), noteKey: keys.noteKey, noteKeyV2: new Uint8Array(32),
    privateKey: (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"])).privateKey,
    publicKeyB64: identity.publicKeySpkiB64,
  };
  const originalSeal = keyCrypto.sealPrivateKeyForUpload;
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  let privateBytes: Uint8Array | undefined;
  let newWrappingKey: Uint8Array | undefined;
  const ended = vi.fn();
  try {
    vi.spyOn(api, "patients").mockResolvedValue([]);
    vi.spyOn(auth, "saltFor").mockResolvedValue({ salt: keyCrypto.toBase64(salt) });
    vi.spyOn(api, "me").mockResolvedValue({
      username, display_name: "Clinician", totp_enabled: false, wrap_pub_key: identity.publicKeySpkiB64,
      wrap_key_blob: identity.wrapKeyBlobB64, custody_version: 1,
    });
    const commit = vi.spyOn(api, "changePasswordAtomic").mockResolvedValue(null);
    vi.spyOn(keyCrypto, "sealPrivateKeyForUpload").mockImplementation(async (...args) => {
      expect(args[1].some(byte => byte !== 0), "The genuine reseal must receive the unlocked private key.").toBe(true);
      const sealed = await originalSeal(...args);
      newWrappingKey = args[0];
      privateBytes = args[1];
      await pause;
      return sealed;
    });
    const root = await render(<PatientsView session={session} displayName="Clinician"
      onOpen={() => {}} onSignOut={ended} onSessionsEnded={ended} />);
    await flush();
    await press(root, "Show account security");
    await typeInto(root, "Current password", currentPassword);
    await typeInto(root, "New password", "Updated!synthetic2");
    await typeInto(root, "Repeat new password", "Updated!synthetic2");
    await press(root, "Change password");
    await vi.waitFor(() => expect(privateBytes).toBeDefined(), { timeout: 5_000 });
    expect(privateBytes?.every(byte => byte === 0), "The native reseal must already have wiped the private bytes.").toBe(true);
    expect(newWrappingKey?.some(byte => byte !== 0)).toBe(true);
    await act(async () => root.unmount());
    release();
    await vi.waitFor(() => expect(newWrappingKey?.every(byte => byte === 0)).toBe(true));
    expect(privateBytes?.every(byte => byte === 0)).toBe(true);
    expect(commit, "A retired form must not submit credential ciphertext.").not.toHaveBeenCalled();
    expect(ended).not.toHaveBeenCalled();
  } finally {
    release();
    vi.restoreAllMocks();
    master.fill(0);
    keys.authKey.fill(0);
    keys.noteKey.fill(0);
    keys.wrapKek.fill(0);
  }
}, 12_000);
