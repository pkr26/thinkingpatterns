import { hkdfSync, pbkdf2Sync } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, auth, clearSession, sessionAbortSignal } from "../src/api/client";
import { freshStepUp, verifyPasswordForVault } from "../src/reauth";
import { vault } from "../src/vault";
import { installSession, jsonResponse, resetTestState, stubFetch } from "./helpers/api";

const owner = "fresh-verifier-owner";
const username = "alice";
const password = "fresh, independent verifier";
const salt = Buffer.alloc(16, 31);
const encodedSalt = salt.toString("base64");
const master = pbkdf2Sync(password, salt, 600_000, 32, "sha256");
const authKey = new Uint8Array(hkdfSync("sha256", master, new Uint8Array(32), "mindpattern/auth/v1", 32));
master.fill(0);
const envelope = {
  key_scheme: "v2" as const,
  kdf_params: { algorithm: "pbkdf2-sha256" as const, version: 1, iterations: 100_000 },
  salt: encodedSalt,
  wrapped_data_key: null,
};

function useCredentialService() {
  return stubFetch(url => {
    if (url.endsWith("/auth/salt")) return jsonResponse({ salt: encodedSalt });
    if (url.endsWith("/auth/key-envelope")) return jsonResponse(envelope);
    return jsonResponse({ proof: "authenticated-bearer-proof", action: "account_delete", expires_in: 120 });
  });
}

beforeEach(() => {
  resetTestState();
  installSession(owner, username);
  vault.unlock({ authKey: authKey.slice(), dataKey: new Uint8Array(32).fill(30) }, owner);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vault.lock();
});

it("issues one action-bound proof for the authenticated vault and bearer", async () => {
  const transport = useCredentialService();
  expect(await freshStepUp(password, "account_delete")).toEqual({ ok: true, proof: "authenticated-bearer-proof" });
  const proofRequests = transport.mock.calls.filter(([url]) => String(url).endsWith("/account/step-up"));
  expect(proofRequests).toHaveLength(1);
  expect(JSON.parse(String(proofRequests[0]?.[1]?.body))).toEqual({
    verifier: Buffer.from(authKey).toString("base64"),
    action: "account_delete",
  });
});

it("refuses password verification and proof issuance when the open vault belongs to another account", async () => {
  installSession("replacement-owner", username);
  const transport = useCredentialService();
  await expect(verifyPasswordForVault(password)).resolves.toEqual({ ok: false, reason: "locked" });
  await expect(freshStepUp(password, "account_delete")).resolves.toEqual({ ok: false, reason: "locked" });
  expect(transport).not.toHaveBeenCalled();
});

it("abandons a verifier when the same account obtains a new bearer during credential retrieval", async () => {
  vi.spyOn(api, "keyEnvelope").mockResolvedValue(envelope);
  let sendSalt!: (value: { salt: string }) => void;
  vi.spyOn(auth, "saltFor").mockImplementation(() => new Promise(resolve => { sendSalt = resolve; }));
  const verifying = verifyPasswordForVault(password);
  expect(sendSalt).toBeTypeOf("function");
  installSession(owner, username);
  sendSalt({ salt: encodedSalt });
  await expect(verifying).resolves.toEqual({ ok: false, reason: "locked" });
});

it.each(["locked", "unverified"])("reports a %s vault before looking up an absent session", async condition => {
  if (condition === "locked") vault.lock();
  else vault.unlock({ authKey: authKey.slice(), dataKey: new Uint8Array(32) });
  clearSession();
  const transport = useCredentialService();
  expect(await verifyPasswordForVault(password)).toEqual({ ok: false, reason: "locked" });
  expect(transport).not.toHaveBeenCalled();
});

it("does not start credential retrieval in an abort listener for the retiring bearer", async () => {
  const saltRequest = vi.spyOn(auth, "saltFor").mockResolvedValue({ salt: encodedSalt });
  const envelopeRequest = vi.spyOn(api, "keyEnvelope").mockResolvedValue(envelope);
  const outcome = new Promise(resolve => {
    sessionAbortSignal()!.addEventListener("abort", () => {
      resolve(verifyPasswordForVault(password));
    }, { once: true });
  });
  clearSession();
  await expect(outcome).resolves.toEqual({ ok: false, reason: "locked" });
  expect(saltRequest).not.toHaveBeenCalled();
  expect(envelopeRequest).not.toHaveBeenCalled();
});

it("reports a missing account-key envelope as an unsupported key format", async () => {
  const transport = stubFetch(url => url.endsWith("/auth/salt")
    ? jsonResponse({ salt: encodedSalt })
    : new Response(null, { status: 204 }));
  expect(await verifyPasswordForVault(password)).toEqual({ ok: false, reason: "key-format" });
  expect(transport).toHaveBeenCalledTimes(2);
});

it("does not publish a step-up request failure from a retired bearer", async () => {
  useCredentialService();
  let startProof!: () => void;
  let refuseProof: ((error: Error) => void) | undefined;
  const requesting = new Promise<void>(resolve => { startProof = resolve; });
  vi.spyOn(api, "stepUp").mockImplementation(() => new Promise<never>((_resolve, reject) => {
    refuseProof = reject;
    startProof();
  }));
  const outcome = freshStepUp(password, "account_delete");
  try {
    const first = await Promise.race([requesting.then(() => "requested"), outcome.then(() => "settled", () => "settled")]);
    expect(first).toBe("requested");
    installSession(owner, username);
    refuseProof?.(new Error("Retired proof request could not complete"));
    await expect(outcome).resolves.toEqual({ ok: false, reason: "locked" });
  } finally {
    refuseProof?.(new Error("Proof request fixture was retired"));
    await outcome.catch(() => undefined);
  }
});
