/** Require fresh password verification for sensitive account operations. */
import { api, ApiError } from "./api/client";
import { deriveKeysAsync } from "./crypto/journalCrypto";
import { zeroize } from "./crypto/kdf";
import { vault } from "./vault";
import { localWriteScopeEpoch } from "./localWriteGuard";

/** Constant-time equality for equal-length secret buffers. */
function keysEqual(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/**
 * Pad the local-mismatch feedback loop exactly like UnlockScreen's offline-proof delay
 * (FAILED_PROOF_DELAY_MS). PBKDF2 already costs ~100-400ms per guess; without this pause a caller
 * looping wrong passwords through the dialog gets a tight retry cadence on top of the derivation
 * cost. Exported for the pin test.
 */
export const LOCAL_MISMATCH_DELAY_MS = 500;

async function delayLocalMismatch(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, LOCAL_MISMATCH_DELAY_MS));
}

export type ReauthResult =
  | { ok: true; verifierB64: string }
  | { ok: false; reason: "locked" | "no-account" | "wrong-password" | "offline" };

/**
 * Compare the derived auth key with the vault’s known key or verify it online after biometric
 * unlock. Wipe derived buffers on every exit.
 */
export async function verifyPasswordForVault(password: string, options?: { saltB64: string }): Promise<ReauthResult> {
  if (!password) return { ok: false, reason: "wrong-password" };
  if (!vault.canReauthenticate()) return { ok: false, reason: "locked" };
  // Capture the original vault before any account, salt or KDF await.
  // A late proof may never authenticate or mutate a replacement session.
  const epoch = localWriteScopeEpoch(), owner = vault.ownerUserId(), original = vault.get();
  const current = () => {
    if (epoch !== localWriteScopeEpoch() || owner !== vault.ownerUserId() || !vault.canReauthenticate()) return false;
    const now = vault.get();
    return now.dataKey === original.dataKey && now.authKey === original.authKey;
  };
  let derived: Awaited<ReturnType<typeof deriveKeysAsync>> | null = null;
  try {
    const username = await api.getUsername();
    if (!current()) return { ok: false, reason: "locked" };
    if (!username) return { ok: false, reason: "no-account" };
    let saltB64: string | null = options?.saltB64 ?? await api.getCachedSalt(username);
    if (!current()) return { ok: false, reason: "locked" };
    if (!saltB64) {
      try {
        const { salt } = await api.saltFor(username);
        if (!current()) return { ok: false, reason: "locked" };
        saltB64 = salt;
        await api.cacheSalt(username, salt);
        if (!current()) return { ok: false, reason: "locked" };
      } catch {
        return { ok: false, reason: current() ? "offline" : "locked" };
      }
    }
    if (!saltB64) return { ok: false, reason: "offline" };
    derived = await deriveKeysAsync(password, Buffer.from(saltB64, "base64"));
    if (!current()) return { ok: false, reason: "locked" };
    if (!original.authKeyKnown) {
      try {
        const result = await api.login(username, derived.authKey.toString("base64"));
        if (!current()) return { ok: false, reason: "locked" };
        if (owner !== null && result.user_id !== owner) return { ok: false, reason: "locked" };
        const verifierB64 = derived.authKey.toString("base64");
        // The vault owns a separate copy; finally always wipes the derivation.
        vault.adoptAuthKey(Buffer.from(derived.authKey));
        return { ok: true, verifierB64 };
      } catch (err) {
        if (!current()) return { ok: false, reason: "locked" };
        if (err instanceof ApiError && err.status === 401) return { ok: false, reason: "wrong-password" };
        return { ok: false, reason: "offline" };
      }
    }
    if (!keysEqual(derived.authKey, original.authKey)) {
      await delayLocalMismatch();
      return { ok: false, reason: current() ? "wrong-password" : "locked" };
    }
    return { ok: true, verifierB64: derived.authKey.toString("base64") };
  } finally {
    if (derived) zeroize(derived.masterKey, derived.authKey, derived.dataKey);
  }
}

/**
 * Why did a verifier-checked call (account deletion, LLM consent) fail?
 *
 * 403 verification_failed = the verifier itself was rejected: the typed
 * password no longer matches the account's current credentials (or the
 * local derivation drifted). This is NOT a session death — the vault can
 * stay unlocked and the user may retry with another password.
 *
 * 401 = the session itself is dead; the client's unauthorized hook has
 * already locked the vault by the time the caller sees the error, so the
 * only path forward is re-unlock. (A failed LOGIN's 401 carries no token
 * and never trips that hook — see setUnauthorizedHandler.)
 *
 * The v1 error code is authoritative; a legacy server without the envelope
 * maps 403-on-a-verified-endpoint to the same meaning (detail-text
 * fallback).
 */
export function isVerificationFailedError(err: unknown): boolean {
  if (!(err instanceof ApiError) || err.status !== 403) return false;
  return err.code === undefined || err.code === "verification_failed";
}

export function isSessionExpiredError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 401;
}
